import { describe, expect, it } from 'vitest';
import type { FlowSetupPreview } from '#contracts';
import { boardSetupSummary, buildFlowSetupRequest, hasPendingFlowSetupWork } from './flow-setup-model.js';

const basePreview: FlowSetupPreview = {
  project_id: '11111111-1111-4111-8111-111111111111',
  base_branch: 'main',
  pending_files: [],
  legacy_files: ['docs/agents/domain.md'],
  missing_labels: [],
  board_mode: 'configured',
  board_id: 'PVT_1',
  board_candidates: [],
  ready_for_agent_candidates: [
    { id: 'I_1', number: 1, title: 'Issue 1', url: 'https://github.com/acme/widgets/issues/1' },
  ],
};

describe('flow-setup web model', () => {
  it('omits unconfirmed legacy files and unconfirmed issue IDs from the request', () => {
    expect(buildFlowSetupRequest({
      preview: basePreview,
      confirmedLegacyFiles: [],
      selectedBoardId: '',
      confirmedIssueIds: [],
    })).toEqual({});
  });

  it('includes only confirmed legacy files, selected board when awaiting choice, and confirmed issue IDs', () => {
    const preview: FlowSetupPreview = {
      ...basePreview,
      board_mode: 'awaiting_choice',
      board_id: null,
      board_candidates: [
        { id: 'PVT_A', number: 1, title: 'Board A', url: 'https://github.com/orgs/acme/projects/1', owner_id: 'O_1', owner_login: 'acme' },
      ],
    };
    expect(buildFlowSetupRequest({
      preview,
      confirmedLegacyFiles: ['docs/agents/domain.md', 'docs/agents/edited.md'],
      selectedBoardId: 'PVT_A',
      confirmedIssueIds: ['I_1', 'I_unknown'],
    })).toEqual({
      replace_legacy_files: ['docs/agents/domain.md'],
      github_project_id: 'PVT_A',
      ready_for_agent_issue_ids: ['I_1'],
    });
  });

  it('summarizes board state and detects when nothing remains to configure', () => {
    expect(boardSetupSummary(basePreview)).toContain('já está vinculado');
    expect(hasPendingFlowSetupWork(basePreview)).toBe(true);
    expect(hasPendingFlowSetupWork({
      ...basePreview,
      legacy_files: [],
      ready_for_agent_candidates: [],
    })).toBe(false);
  });
});
