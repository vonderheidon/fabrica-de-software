import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProfileChanges } from '#contracts';
import { createGuide } from '../../apps/controller/src/modules/guide/index.js';
import type { Execution, GuideSessionRequest } from '../../apps/controller/src/modules/execution/index.js';
import { OperationError, openStorage, type Storage } from '../../apps/controller/src/modules/storage/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const create = (name: string, profile_type: 'implementer' | 'reviewer' | 'guide'): ProfileChanges[number] =>
  ({ action: 'create', profile: { name, profile_type, executor: 'maestri-omp', provider: 'anthropic', model: `model-${profile_type}`, effort: 'high', guidance: '' } });

function fixture(options: { guideProfile?: boolean; skills?: 'complete' | 'missing'; source?: 'local' | 'github' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-guide-'));
  const storage: Storage = openStorage({ dataDirectory: directory });
  const db = new Database(join(directory, 'factory.sqlite'));
  cleanups.push(() => { db.close(); storage.close(); rmSync(directory, { recursive: true, force: true }); });
  const profiles = [create('Implementador', 'implementer'), create('Revisor', 'reviewer'), ...(options.guideProfile === false ? [] : [create('Guia', 'guide')])];
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, body: { changes: {}, profile_changes: profiles }, changes: {} });
  const folder = join(directory, 'projeto');
  const source = { kind: options.source ?? 'local', location: options.source === 'github' ? 'https://github.com/o/r' : folder } as const;
  const projectId = storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined, body: { name: 'Projeto', source, base_branch: 'main' },
    source: { ...source, repository_id: 'R_1', repository_url: 'https://github.com/o/r' }, originNotes: [] }).resource.id;
  const requests: GuideSessionRequest[] = [];
  const execution = { openGuideSession: vi.fn(async (request: GuideSessionRequest) => { requests.push(request); return { sessionId: 's1', terminalName: 'factory-t1', action: 'opened' as const }; }) } satisfies Pick<Execution, 'openGuideSession'>;
  const board = { sync: vi.fn(async (_projectId: string) => ({})) };
  const requireSkills = vi.fn(async () => {
    if (options.skills === 'missing') throw new OperationError(409, 'REQUIRED_SKILLS_MISSING', 'Faltam skills obrigatórias do plugin mattpocock-skills: tdd.', { recovery: 'Reinicie a Fábrica digitando fabrica no Terminal-âncora.' });
  });
  const guide = createGuide({ storage, execution, board: board as never, requireSkills, logFailure: vi.fn() });
  const counts = () => ['attempts', 'passages', 'passage_results'].map(table => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { storage, guide, execution, board, requireSkills, projectId, folder, requests, counts };
}

describe('Conversar com o Guia', () => {
  it('opens the session in the project folder with the guide profile, not another role profile', async () => {
    const f = fixture();
    const outcome = await f.guide.open(f.projectId, {});
    expect(outcome).toMatchObject({ action: 'opened' });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ projectId: f.projectId, cwd: f.folder, profile: { provider: 'anthropic', model: 'model-guide', effort: 'high' } });
    expect(f.requests[0]!.newSession).toBeFalsy();
  });

  it('AC-2: Nova sessão is passed on so another terminal opens', async () => {
    const f = fixture();
    await f.guide.open(f.projectId, { newSession: true });
    expect(f.requests[0]!.newSession).toBe(true);
  });

  it('AC-3: the end of the session synchronizes the Quadro of that project through the board', async () => {
    const f = fixture();
    await f.guide.open(f.projectId, {});
    expect(f.board.sync).not.toHaveBeenCalled();
    f.requests[0]!.onEnded();
    expect(f.board.sync).toHaveBeenCalledWith(f.projectId);
  });

  it('AC-3: a sync that fails at the end of the session only reaches the log', async () => {
    const f = fixture();
    f.board.sync.mockRejectedValueOnce(new Error('rate limited'));
    await f.guide.open(f.projectId, {});
    expect(() => f.requests[0]!.onEnded()).not.toThrow();
    await Promise.resolve(); await Promise.resolve();
  });

  it('AC-4: without a guide profile nothing opens and the reason says so', async () => {
    const f = fixture({ guideProfile: false });
    await expect(f.guide.open(f.projectId, {})).rejects.toMatchObject({ statusCode: 409, code: 'GUIDE_PROFILE_MISSING', message: expect.stringContaining('Guia') });
    expect(f.execution.openGuideSession).not.toHaveBeenCalled();
  });

  it('AC-4: with a required skill missing nothing opens and the reason names it and the way to fix it', async () => {
    const f = fixture({ skills: 'missing' });
    await expect(f.guide.open(f.projectId, {})).rejects.toMatchObject({ statusCode: 409, code: 'REQUIRED_SKILLS_MISSING', message: expect.stringContaining('tdd'), details: { recovery: expect.stringContaining('fabrica') } });
    expect(f.execution.openGuideSession).not.toHaveBeenCalled();
  });

  it('AC-4: a project without a Pasta do projeto opens nothing', async () => {
    const f = fixture({ source: 'github' });
    await expect(f.guide.open(f.projectId, {})).rejects.toMatchObject({ statusCode: 409, code: 'GUIDE_PROJECT_FOLDER_MISSING' });
    expect(f.execution.openGuideSession).not.toHaveBeenCalled();
  });

  it('AC-5: a session creates no attempt, passage or result record', async () => {
    const f = fixture();
    const before = f.counts();
    await f.guide.open(f.projectId, {});
    await f.guide.open(f.projectId, { newSession: true });
    f.requests[0]!.onEnded();
    expect(f.counts()).toEqual(before);
  });
});
