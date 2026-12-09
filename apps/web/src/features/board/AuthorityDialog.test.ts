// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const requestJson = vi.fn();
const requestJsonWithMetadata = vi.fn();
vi.mock('../../api/http.js', async importOriginal => ({ ...(await importOriginal<typeof import('../../api/http.js')>()),
  requestJson: (...args: unknown[]) => requestJson(...args), requestJsonWithMetadata: (...args: unknown[]) => requestJsonWithMetadata(...args) }));
import { AuthorityDialog } from './AuthorityDialog.js';

const detail = { id: 'attempt-1', project_id: 'p1', phase: 'implementing', expected_account_id: 'acc', issue: { id: 'I_9', number: 9, title: 'Issue da tentativa' },
  authority: null, capabilities: { revalidate: { available: false }, cancel: { available: false } } };
const card = { item_id: 'ITEM_9', kind: 'issue', issue_id: 'I_9', number: 9, title: 'Issue da tentativa', url: null, column: 'in_progress', assignees: [{ id: 'acc', login: 'vonderheidon' }], situation: { code: 'available' } };
const board = (sync: string, columns: Record<string, unknown[]>) => ({ project_id: 'p1', revision: 1, sync: { state: sync, synced_at_ms: 1, retry_at_ms: null },
  esteira: { ligada: true, ocupada: true, project_automation: true, queue_size: 0 }, columns: { backlog: [], ready: [], in_progress: [], in_review: [], ...columns }, done: { expanded: false, loaded: false, cards: [] }, event_cursor: '1' });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  requestJson.mockReset();
  requestJsonWithMetadata.mockReset().mockResolvedValue({ data: detail, etag: '"1"' });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function open(): Promise<string> {
  await act(async () => root.render(createElement(AuthorityDialog, { attemptId: 'attempt-1', onClose: () => undefined, onChanged: () => undefined })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return container.textContent ?? '';
}

it('reads assignees and Status of the issue from the Quadro snapshot, never from the queue', async () => {
  requestJson.mockResolvedValue(board('synced', { in_progress: [card] }));
  const text = await open();
  expect(requestJson.mock.calls.map(call => call[0])).toEqual(['/api/v1/projects/p1/board']);
  expect(text).toContain('@vonderheidon');
  expect(text).toContain('In Progress');
  expect(text).toContain('Issue #9');
});

it('says so when the snapshot does not hold the issue', async () => {
  requestJson.mockResolvedValue(board('synced', {}));
  expect(await open()).toContain('Issue não localizada na última leitura do Quadro');
});

it('asks for a sync when the controller has no snapshot yet', async () => {
  requestJson.mockResolvedValue(board('never', {}));
  expect(await open()).toContain('O Quadro ainda não foi sincronizado');
});
