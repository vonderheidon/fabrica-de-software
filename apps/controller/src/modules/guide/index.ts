import type { ExecutionProfileValue } from '#contracts';
import type { Execution, GuideSessionOutcome } from '../execution/index.js';
import type { Board } from '../board/index.js';
import { OperationError, type Storage } from '../storage/index.js';

export interface GuideDependencies {
  storage: Pick<Storage, 'getGlobalConfiguration' | 'getProject'>;
  execution: Pick<Execution, 'openGuideSession'>;
  /** Only its public `refresh`: the Quadro is read again when a session ends. */
  board: Pick<Board, 'refresh'>;
  /** The gate of the required skills: rejects with the reason when any is missing. */
  requireSkills: () => Promise<void>;
  logFailure: (code: string) => void;
}

/** What the Guia does in a session, whatever the entry point. The skills are called by name; the state of the project is read from the repository, never kept here. */
const briefing = [
  'Você é o Guia da Fábrica, nesta Sessão do Guia com o operador, na Pasta do projeto.',
  'Leia o estado real do projeto (Quadro, issues, rótulos, GLOSSARY.md e ADRs), use o /ask-matt como mapa dos fluxos para indicar a skill adequada e rode a skill escolhida nesta mesma sessão.',
  'No /wayfinder, resolva mais de um ticket na mesma sessão enquanto o contexto estiver folgado; só sugira uma sessão nova quando o contexto ficar pesado.',
  'No /to-tickets sobre uma Spec, leia o corpo e os comentários dela, proponha a divisão em fatias verticais com os bloqueios de cada uma e só publique depois que o operador aprovar: cada ticket como sub-issue da Spec, com bloqueios nativos do GitHub, no Project do repositório com Status Backlog, e com ready-for-agent (ou ready-for-human quando exigir uma pessoa). Não feche nem altere a Spec.',
  'Não comande outros agentes nem guarde estado próprio: a verdade fica nas issues e nos documentos do repositório.',
  'Só faça commit quando o operador pedir, e avise que mudanças sem commit não chegam às tentativas.',
].join(' ');

export type GuideTarget =
  | { kind: 'triage'; issueNumber: number; resume?: boolean }
  | { kind: 'next_ticket'; mapNumber: number; ticketNumber: number }
  | { kind: 'generate_tickets'; issueNumber: number }
  | { kind: 'start_project' };

function instructionFor(target: GuideTarget | undefined): string | undefined {
  if (!target) return undefined;
  if (target.kind === 'triage') {
    return target.resume ? `Retome /triage na issue #${target.issueNumber}.` : `Use /triage na issue #${target.issueNumber}.`;
  }
  if (target.kind === 'start_project') {
    return 'Use /grill-with-docs para entrevistar o operador sobre a ideia do projeto, começando pela entrevista inicial. Quando a ideia não couber numa sessão, proponha passar ao /wayfinder.';
  }
  if (target.kind === 'generate_tickets') {
    return `Use /to-tickets na Spec #${target.issueNumber} e publique os tickets aprovados como sub-issues da Spec #${target.issueNumber}.`;
  }
  return `Use /wayfinder no mapa #${target.mapNumber} para resolver o ticket #${target.ticketNumber} da fronteira.`;
}

export function createGuide({ storage, execution, board, requireSkills, logFailure }: GuideDependencies) {
  return {
    /**
     * "Conversar com o Guia" or a card action (`target`): focuses or instructs the current Sessão do Guia of the project, or opens one; `newSession` opens another.
     * Refused, with nothing opened, without the required skills, a guide profile or a Pasta do projeto. No attempt, passage or result exists for a session.
     */
    async open(projectId: string, { newSession = false, target }: { newSession?: boolean; target?: GuideTarget }): Promise<GuideSessionOutcome> {
      const { project } = storage.getProject(projectId).view;
      await requireSkills();
      const stored = storage.getGlobalConfiguration().view.profiles.find(profile => profile.profile_type === 'guide');
      if (!stored) throw new OperationError(409, 'GUIDE_PROFILE_MISSING', 'Falta o perfil do Guia.', { recovery: 'Crie um perfil com o papel Guia em Configuração, na tela de Perfis.' });
      if (project.source.kind !== 'local') throw new OperationError(409, 'GUIDE_PROJECT_FOLDER_MISSING', 'Este projeto não tem Pasta do projeto: o Guia trabalha nela.', { recovery: 'Importe o projeto de novo para que ele ganhe uma Pasta do projeto.' });
      const profile: ExecutionProfileValue = { id: stored.id, name: stored.name, executor: stored.executor, provider: stored.provider, model: stored.model, effort: stored.effort, guidance: stored.guidance };
      const instruction = instructionFor(target);
      return execution.openGuideSession({ projectId, cwd: project.source.location, profile, newSession,
        briefing: [briefing, profile.guidance].filter(Boolean).join('\n\n'),
        ...(instruction ? { instruction } : {}),
        onEnded: () => { void board.refresh(projectId).catch(() => logFailure('GUIDE_BOARD_SYNC_FAILED')); } });
    },
  };
}
export type Guide = ReturnType<typeof createGuide>;
