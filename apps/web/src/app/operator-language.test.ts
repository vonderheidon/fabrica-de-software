import { describe, expect, it } from 'vitest';
import { CONTROLLER_EVENT_TYPES, TECHNICAL_EVENT_TYPES } from '#contracts';
import { diagnosticCopyFor, isKnownOperatorEvent, isPortugueseOperatorText, operatorErrorMessage, operatorEventLabel, operatorFactLabel, operatorState, operatorVisibleFactValue } from './operator-language.js';
import { fieldGuidanceFor } from '../features/projects/FieldHelp.js';

describe('operator language', () => {
  it('explains the exhausted integration limit instead of hiding it behind a generic failure', () => {
    const message = operatorErrorMessage('INTEGRATION_LIMIT','Publication or projection remains pending.');
    expect(message).toContain('limite de correções');
    expect(message).toContain('versão aprovada foi preservada');
    expect(message).toContain('nova tentativa');
  });
  it('keeps a concrete prerequisite message instead of claiming data changed', () => {
    expect(operatorErrorMessage('ISSUE_OBJECTIVE_REQUIRED', 'O objetivo da issue está ausente ou não foi reconhecido.', 409)).toBe('O objetivo da issue está ausente ou não foi reconhecido.');
    expect(operatorErrorMessage('ISSUE_CLOSED', 'Issue is closed.', 409)).toBe('Issue fechada');
  });
  it('describes every persisted Kanban creation operation and transition', () => {
    const operations = {
      create_board: 'Criação do quadro Kanban', configure_status: 'Configuração das colunas do Kanban',
      link_repository: 'Vínculo do repositório ao Kanban', configure_view: 'Configuração da visualização Kanban',
      verify_board: 'Verificação do quadro Kanban',
    };
    const states = { accepted: 'solicitada', running: 'em andamento', sent: 'solicitação enviada ao GitHub', confirmed: 'confirmada', failed_known: 'falhou', unknown: 'resultado sem confirmação' };
    for (const [operation, label] of Object.entries(operations)) {
      for (const [state, description] of Object.entries(states)) {
        const event = `creation.board.${operation}.${state}`;
        expect(operatorEventLabel(event)).toBe(`${label}: ${description}`);
        expect(isKnownOperatorEvent(event)).toBe(true);
      }
    }
    expect(isKnownOperatorEvent('creation.board.future.confirmed')).toBe(false);
  });
  it('explains Git incompatibility and config failures without blaming the configured identity', () => {
    const unsupported = diagnosticCopyFor('GIT_VERSION_UNSUPPORTED', 'unavailable');
    expect(unsupported.cause).toContain('--no-lazy-fetch');
    expect(unsupported.nextAction).toContain('2.45.0');
    const config = diagnosticCopyFor('SCAFFOLD_GIT_CONFIG_FAILED_EXIT_129', 'failed');
    expect(config.cause).toContain('Código de saída do Git: 129');
    expect(config.nextAction).toContain('Não reconfigure nome e e-mail');
    expect(config.title).not.toBe(diagnosticCopyFor('SCAFFOLD_GIT_IDENTITY_REQUIRED', 'failed').title);
  });
  it('recognizes persisted creation events and explains missing project configuration', () => {
    for (const event of ['creation.accepted', 'creation.completed', 'creation.stopped', 'creation.directory.running', 'creation.files.confirmed', 'creation.git.unknown', 'creation.baseline.confirmed', 'creation.reconcile.accepted', 'creation.reconciled']) {
      expect(isKnownOperatorEvent(event), event).toBe(true);
      expect(operatorEventLabel(event)).not.toBe('Atualização registrada');
    }
    expect(isKnownOperatorEvent('creation.future.running')).toBe(false);
    expect(operatorState('completed').known).toBe(true);
    for (const code of ['PROJECT_REQUIRED', 'REMOTE_UNCONFIRMED', 'PROFILES_REQUIRED']) {
      const copy = diagnosticCopyFor(code, 'blocked', 'Internal message', 'Configure exact IDs');
      expect(copy.cause).not.toContain('Internal');
      expect(copy.nextAction).toContain('configuração');
      expect(copy.nextAction).not.toContain('Registros');
    }
    expect(fieldGuidanceFor('GitHub Project')).toContain('todos os modos');
  });
  it('explains an unlinked GitHub account in operator language with a next step', () => {
    expect(diagnosticCopyFor('ACCOUNT_UNOBSERVED', 'blocked', 'ACCOUNT_UNOBSERVED', 'Bind account')).toEqual({
      title: 'Vincule uma conta GitHub',
      cause: 'Nenhuma conta GitHub foi vinculada a esta instalação.',
      nextAction: 'Abra Configuração, verifique o status do GitHub e vincule uma conta ativa.',
    });
  });

  it('translates state labels and leaves unknown states with an explicit neutral fallback', () => {
    expect(operatorState('in_review')).toEqual({ label: 'Em revisão', known: true });
    expect(operatorState('future_executor_state')).toEqual({ label: 'Estado desconhecido', known: false });
    expect(operatorVisibleFactValue('state', 'future_executor_state')).toBe('Estado desconhecido');
  });

  it('uses Portuguese labels for required diagnostic facts in snake_case and camelCase', () => {
    expect(operatorFactLabel('expected_account_id')).toBe('Conta esperada');
    expect(operatorFactLabel('observedHost')).toBe('Host observado');
    expect(operatorFactLabel('profileCount')).toBe('Perfis disponíveis');
  });

  it('keeps existing Portuguese error text and replaces unlocalized text', () => {
    expect(operatorErrorMessage('BLOCKED', 'Revise a configuração.', 409)).toBe('Revise a configuração.');
    expect(operatorErrorMessage('BLOCKED', 'Internal operation error.', 500)).toContain('O controlador não conseguiu concluir a solicitação');
    expect(isPortugueseOperatorText('Vincule a conta em Configuração.')).toBe(true);
  });

  it('explains TTL separately from the two exact minute controls without restoring removed settings', () => {
    const ttl = fieldGuidanceFor('TTL da pergunta configurado');
    expect(ttl).toMatch(/pergunta|responder ao agente/);
    expect(ttl).toContain('prazo');
    expect(fieldGuidanceFor('TTL de pergunta configurado')).toContain('aguarda resposta antes de expirar');
    expect(fieldGuidanceFor('Intervalo de consulta')).toContain('minutos');
    expect(fieldGuidanceFor('Tempo ativo por passagem')).toContain('minutos');
    expect(fieldGuidanceFor('Ordem de prioridade')).toMatch(/crescente ou decrescente/i);
    for (const help of [ttl, fieldGuidanceFor('Raiz dos projetos'), fieldGuidanceFor('Executor')]) {
      expect(help).not.toMatch(/host manual|diretório de dados|workspace maestri id|teto de inferência/i);
    }
  });

  it('states that profile guidance is effective while technical contracts remain fixed', () => {
    const help = fieldGuidanceFor('Orientações opcionais');
    expect(help).toContain('comportamentais efetivas');
    expect(help).toContain('não altera papel, critérios, permissões');
    expect(help).toContain('schemas técnicos ou limites');
  });

  it('has field-specific guidance for every project and preparation control', () => {
    const labels = [
      'Nome do projeto', 'Tipo de origem', 'Pasta local existente', 'URL do repositório GitHub',
      'Branch-base', 'Raiz dos projetos', 'Intervalo de consulta', 'Tempo ativo por passagem',
      'TTL de pergunta configurado', 'TTL de pergunta valor', 'TTL de pergunta unidade',
      'Automação global habilitada', 'Pasta do projeto', 'Nome da pasta',
      'Perfil implementador', 'Perfil revisor', 'Limite de correções', 'Modo de entrega padrão',
      'Automação deste projeto habilitada', 'Ordem de prioridade', 'Campo de prioridade (ID)',
      'Usar posição do quadro', 'Orientações do projeto', 'GitHub Project', 'Campo Status',
      'Status Ready', 'Status Em andamento', 'Status Em revisão', 'Status Entregue', 'Orientações opcionais',
      'Modo de entrega', 'Orientação', 'Issue', 'Projeto', 'Executor', 'Provider', 'Modelo', 'Esforço',
    ];

    for (const label of labels) {
      const help = fieldGuidanceFor(label);
      expect(help.trim(), label).not.toBe('');
      expect(help, label).not.toBe(label);
    }
  });

  it('explains every partial-repair block and unsupported-content refusal in Portuguese', () => {
    for (const code of [
      'PROJECT_FOLDER_REPAIR_FAILED',
      'PROJECT_FOLDER_REPAIR_REFUSED',
      'PROJECT_FOLDER_SUBMODULE_UNSUPPORTED',
      'PROJECT_FOLDER_SYMLINK_UNSUPPORTED',
      'PROJECT_FOLDER_NTFS_NAME_INVALID',
      'PROJECT_FOLDER_FILTER_UNSUPPORTED',
      'PROJECT_FOLDER_SPARSE_CHECKOUT',
    ]) {
      const message = operatorErrorMessage(code, '');
      expect(isPortugueseOperatorText(message), code).toBe(true);
      expect(message, code).not.toBe('A solicitação não pôde ser concluída. Consulte o estado atual antes de tentar novamente.');
    }
  });

  describe('Histórico: events of the operator commands', () => {
    it('AC-3: a command that recorded its issue says which one, with the destination of a move', () => {
      expect(operatorEventLabel('issue.status.moved', { issueNumber: 12, destination: 'Ready' })).toBe('#12 movida para Ready');
      expect(operatorEventLabel('issue.status.moved', { issueNumber: 12, destination: 'Backlog' })).toBe('#12 movida para Backlog');
      expect(operatorEventLabel('issue.status.moved', { issueNumber: 12, destination: 'Done' })).toBe('#12 movida para Done');
      expect(operatorEventLabel('issue.execute.queued', { issueNumber: 12 })).toBe('#12 · Executar: entrou na Fila Ready');
      expect(operatorEventLabel('issue.execute.started', { issueNumber: 12 })).toBe('#12 · Executar: tentativa iniciada');
      expect(operatorEventLabel('issue.execute.lost_race', { issueNumber: 12 })).toBe('#12 · Executar: outra pessoa assumiu antes');
      expect(operatorEventLabel('issue.execute.failed', { issueNumber: 12 })).toBe('#12 · Executar: falhou');
      expect(operatorEventLabel('issue.status.lost_race', { issueNumber: 12 })).toBe('#12 · Mover: outra pessoa assumiu antes');
      expect(operatorEventLabel('issue.status.failed', { issueNumber: 12 })).toBe('#12 · Mover: falhou');
      expect(operatorEventLabel('issue.settings-updated', { issueNumber: 12 })).toBe('#12 · Ajustes da issue salvos');
    });

    it('AC-7: a reorder says "#12 reordenada em Ready", or generically for an event recorded without the issue', () => {
      expect(operatorEventLabel('issue.reorder.moved', { issueNumber: 12, destination: 'Ready' })).toBe('#12 reordenada em Ready');
      expect(operatorEventLabel('issue.reorder.moved', { issueNumber: 12, destination: 'Backlog' })).toBe('#12 reordenada em Backlog');
      expect(operatorEventLabel('issue.reorder.moved')).toBe('Card reordenado');
      expect(operatorEventLabel('issue.reorder.failed', { issueNumber: 12 })).toBe('#12 · Reordenar: falhou');
      expect(operatorEventLabel('issue.reorder.failed')).toBe('Reordenar: falhou');
    });
    it('AC-4: the old events, recorded without an issue, say it generically and without a number', () => {
      expect(operatorEventLabel('issue.status.moved')).toBe('Card movido');
      expect(operatorEventLabel('issue.execute.queued')).toBe('Executar: na Fila Ready');
      expect(operatorEventLabel('issue.execute.started')).toBe('Executar: tentativa iniciada');
      expect(operatorEventLabel('issue.status.failed')).toBe('Mover: falhou');
      expect(operatorEventLabel('issue.settings-updated')).toBe('Ajustes da issue salvos');
      for (const type of CONTROLLER_EVENT_TYPES.filter(type => type.startsWith('issue.'))) expect(operatorEventLabel(type), type).not.toMatch(/#\d/);
    });
  });
  it('AC-5: every event type of the Spec table has a text', () => {
    const texts: Record<string, string> = {
      'issue.settings-updated': 'Ajustes da issue salvos',
      'project.flow_setup.completed': 'Configurar fluxo: concluído', 'project.flow_setup.awaiting_choice': 'Configurar fluxo: aguardando escolha', 'project.flow_setup.failed': 'Configurar fluxo: falhou',
      'project.flow_board.create_board.confirmed': 'Configurar fluxo · Quadro: Criação do quadro Kanban (confirmada)',
      'project.flow_board.configure_status.running': 'Configurar fluxo · Quadro: Configuração das colunas do Kanban (em andamento)',
      'project.storage_transition.accepted': 'Mudança da pasta do projeto: solicitada', 'attempt.decision.accepted': 'Decisão do operador registrada',
      'attempt.blocked': 'Tentativa bloqueada', 'implementation.blocked': 'Implementação bloqueada', 'integration.planned': 'Integração planejada',
      'attempt.workspace-cleanup-completed': 'Limpeza do ambiente: concluída', 'attempt.workspace-cleanup-pending': 'Limpeza do ambiente: pendente',
      'workspace.starting': 'Ambiente da tentativa: iniciando',
    };
    for (const [type, text] of Object.entries(texts)) expect(operatorEventLabel(type), type).toBe(text);
  });
  it('AC-6: every event type the controller records has a text or is technical', () => {
    const technical: readonly string[] = TECHNICAL_EVENT_TYPES;
    expect(technical).toContain('board.updated');
    const missing = CONTROLLER_EVENT_TYPES.filter(type => !technical.includes(type) && !isKnownOperatorEvent(type));
    expect(missing).toEqual([]);
    expect(new Set(CONTROLLER_EVENT_TYPES).size).toBe(CONTROLLER_EVENT_TYPES.length);
    // The guard itself: a type that is neither labeled nor technical is the one it reports.
    expect(['issue.future.moved'].filter(type => !technical.includes(type) && !isKnownOperatorEvent(type))).toEqual(['issue.future.moved']);
  });
});
