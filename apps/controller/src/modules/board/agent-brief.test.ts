import { describe, expect, it } from 'vitest';
import type { BoardItem } from '#contracts';
import type { IssueObservation } from '../github/index.js';
import type { Mapping } from './context.js';
import { contentOf } from './issue-view.js';
import { versionOfItem, versionOfObservation } from './issue-version.js';

const mapping = { id: 'PVT_1', status_field_id: 'STATUS' } as Mapping;
const account = { id: 'U_1', login: 'operator' };
const repository = { id: 'R_1', name: 'repo', owner: account, url: 'https://github.com/operator/repo', defaultBranch: 'main', isPrivate: true, isArchived: false };
const brief = '## Agent Brief\n\n**Summary:** Fazer.\n\n**Acceptance criteria:**\n- [ ] Resultado observável';
const item = (agentBrief?: string): BoardItem => ({ id: 'ITEM_1', archived: false, kind: 'issue', contentId: 'I_1', title: 'Tarefa', url: 'https://x/1', executable: true,
  status: { fieldId: 'STATUS', optionId: 'READY' },
  issue: { number: 1, body: 'Sem critérios.', state: 'OPEN', repository, assignees: [account], assigneesComplete: true, blockers: [], blockersComplete: true, labels: ['ready-for-agent'], labelsComplete: true, ...(agentBrief === undefined ? {} : { agentBrief }) } });
const observation = (agentBrief?: string): IssueObservation => ({ identity: account, project: null, issue: { id: 'I_1', number: 1, url: 'https://x/1', title: 'Tarefa', body: 'Sem critérios.', state: 'OPEN', repository,
  assignees: [account], labels: ['ready-for-agent'], blockers: [], memberships: [{ itemId: 'ITEM_1', projectId: 'PVT_1', archived: false, statusValues: [{ fieldId: 'STATUS', optionId: 'READY', name: 'Ready' }] }], ...(agentBrief === undefined ? {} : { agentBrief }) } });

describe('Agent Brief in the issue preview and version', () => {
  it('AC-1: the preview shows the criteria of the brief when the body has none', () => {
    expect(contentOf(item()).criteria_valid).toBe(false);
    expect(contentOf(item(brief))).toMatchObject({ criteria_valid: true, criteria: [{ id: 'ac-1', text: 'Resultado observável' }] });
  });
  it('AC-5: a new brief changes the version, in the board card and in a fresh observation alike', () => {
    expect(versionOfItem(item(brief), mapping)).not.toBe(versionOfItem(item(), mapping));
    expect(versionOfItem(item(`${brief}\n- [ ] Outro`), mapping)).not.toBe(versionOfItem(item(brief), mapping));
    expect(versionOfObservation(observation(`${brief}\n- [ ] Outro`), mapping)).not.toBe(versionOfObservation(observation(brief), mapping));
    expect(versionOfObservation(observation(brief), mapping)).toBe(versionOfItem(item(brief), mapping));
    expect(versionOfObservation(observation(), mapping)).toBe(versionOfItem(item(), mapping));
  });
});
