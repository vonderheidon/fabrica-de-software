import type { FlowSetupPreview, FlowSetupRequest } from '#contracts';

export function buildFlowSetupRequest(input: {
  preview: FlowSetupPreview;
  confirmedLegacyFiles: readonly string[];
  selectedBoardId: string;
  confirmedIssueIds: readonly string[];
}): FlowSetupRequest {
  const legacy = input.confirmedLegacyFiles.filter(path => input.preview.legacy_files.includes(path));
  const issueIds = input.confirmedIssueIds.filter(id => input.preview.ready_for_agent_candidates.some(candidate => candidate.id === id));
  const body: FlowSetupRequest = {};
  if (legacy.length > 0) body.replace_legacy_files = legacy;
  if (input.preview.board_mode === 'awaiting_choice' && input.selectedBoardId) body.github_project_id = input.selectedBoardId;
  if (issueIds.length > 0) body.ready_for_agent_issue_ids = issueIds;
  return body;
}

export function boardSetupSummary(preview: FlowSetupPreview): string {
  switch (preview.board_mode) {
    case 'configured':
      return 'Um GitHub Project já está vinculado e configurado neste projeto.';
    case 'create':
      return 'Nenhum GitHub Project aberto está vinculado ao repositório; será criado um novo Project com Status e visão Kanban.';
    case 'associate': {
      const target = preview.board_candidates[0];
      return target
        ? `O GitHub Project aberto #${target.number} · ${target.title} (@${target.owner_login}) será configurado e associado ao projeto.`
        : 'O único GitHub Project aberto vinculado ao repositório será associado ao projeto.';
    }
    case 'awaiting_choice':
      return 'Há mais de um GitHub Project aberto vinculado ao repositório. Escolha qual quadro será configurado e associado.';
  }
}

export function hasPendingFlowSetupWork(preview: FlowSetupPreview): boolean {
  return preview.pending_files.length > 0
    || preview.legacy_files.length > 0
    || preview.missing_labels.length > 0
    || preview.board_mode !== 'configured'
    || preview.ready_for_agent_candidates.length > 0;
}
