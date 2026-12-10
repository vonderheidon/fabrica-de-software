import type { ExecutionProfileValue } from '#contracts';
import type { Execution, GuideSessionOutcome } from '../execution/index.js';
import type { Board } from '../board/index.js';
import { OperationError, type Storage } from '../storage/index.js';

export interface GuideDependencies {
  storage: Pick<Storage, 'getGlobalConfiguration' | 'getProject'>;
  execution: Pick<Execution, 'openGuideSession'>;
  /** Only its public `sync`: the Quadro is read again when a session ends. */
  board: Pick<Board, 'sync'>;
  /** The gate of the required skills: rejects with the reason when any is missing. */
  requireSkills: () => Promise<void>;
  logFailure: (code: string) => void;
}

/** What the Guia does in a session, whatever the entry point. The skills are called by name; the state of the project is read from the repository, never kept here. */
const briefing = [
  'Você é o Guia da Fábrica, nesta Sessão do Guia com o operador, na Pasta do projeto.',
  'Leia o estado real do projeto (Quadro, issues, rótulos, GLOSSARY.md e ADRs), use o /ask-matt como mapa dos fluxos para indicar a skill adequada e rode a skill escolhida nesta mesma sessão.',
  'Não comande outros agentes nem guarde estado próprio: a verdade fica nas issues e nos documentos do repositório.',
  'Só faça commit quando o operador pedir, e avise que mudanças sem commit não chegam às tentativas.',
].join(' ');

export function createGuide({ storage, execution, board, requireSkills, logFailure }: GuideDependencies) {
  return {
    /**
     * "Conversar com o Guia": focuses the current Sessão do Guia of the project, or opens one; `newSession` opens another.
     * Refused, with nothing opened, without the required skills, a guide profile or a Pasta do projeto. No attempt, passage or result exists for a session.
     */
    async open(projectId: string, { newSession = false }: { newSession?: boolean }): Promise<GuideSessionOutcome> {
      const { project } = storage.getProject(projectId).view;
      await requireSkills();
      const stored = storage.getGlobalConfiguration().view.profiles.find(profile => profile.profile_type === 'guide');
      if (!stored) throw new OperationError(409, 'GUIDE_PROFILE_MISSING', 'Falta o perfil do Guia.', { recovery: 'Crie um perfil com o papel Guia em Configuração, na tela de Perfis.' });
      if (project.source.kind !== 'local') throw new OperationError(409, 'GUIDE_PROJECT_FOLDER_MISSING', 'Este projeto não tem Pasta do projeto: o Guia trabalha nela.', { recovery: 'Importe o projeto de novo para que ele ganhe uma Pasta do projeto.' });
      const profile: ExecutionProfileValue = { id: stored.id, name: stored.name, executor: stored.executor, provider: stored.provider, model: stored.model, effort: stored.effort, guidance: stored.guidance };
      return execution.openGuideSession({ projectId, cwd: project.source.location, profile, newSession,
        briefing: [briefing, profile.guidance].filter(Boolean).join('\n\n'),
        onEnded: () => { void board.sync(projectId).catch(() => logFailure('GUIDE_BOARD_SYNC_FAILED')); } });
    },
  };
}
export type Guide = ReturnType<typeof createGuide>;
