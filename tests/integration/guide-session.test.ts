import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GuideSessionTarget, ProfileChanges, SessionResponse } from '#contracts';
import { createGuide } from '../../apps/controller/src/modules/guide/index.js';
import type { Execution, GuideSessionRequest } from '../../apps/controller/src/modules/execution/index.js';
import { OperationError, openStorage, type Storage } from '../../apps/controller/src/modules/storage/index.js';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { appForTest, withExecution } from '../fixtures/composition.js';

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
  const board = { refresh: vi.fn(async (_projectId: string) => ({})) };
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

  it('AC-3: the end of the session refreshes the Quadro of that project through the board', async () => {
    const f = fixture();
    await f.guide.open(f.projectId, {});
    expect(f.board.refresh).not.toHaveBeenCalled();
    f.requests[0]!.onEnded();
    expect(f.board.refresh).toHaveBeenCalledWith(f.projectId);
  });

  it('AC-3: a sync that fails at the end of the session only reaches the log', async () => {
    const f = fixture();
    f.board.refresh.mockRejectedValueOnce(new Error('rate limited'));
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

async function httpFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'factory-guide-http-'));
  const storage = openStorage({ dataDirectory: directory });
  const profiles = [create('Implementador', 'implementer'), create('Revisor', 'reviewer'), create('Guia', 'guide')];
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, body: { changes: {}, profile_changes: profiles }, changes: {} });
  const folder = join(directory, 'projeto');
  const source = { kind: 'local' as const, location: folder };
  const projectId = storage.registerProject({ operationId: randomUUID(), expectedRevision: undefined, body: { name: 'Projeto', source, base_branch: 'main' },
    source: { ...source, repository_id: 'R_1', repository_url: 'https://github.com/o/r' }, originNotes: [] }).resource.id;
  const requests: GuideSessionRequest[] = [];
  let opened = false;
  const openGuideSession = vi.fn(async (request: GuideSessionRequest) => {
    requests.push(request);
    if (request.newSession || !opened) {
      opened = true;
      return { sessionId: `s-${requests.length}`, terminalName: `factory-t${requests.length}`, action: 'opened' as const };
    }
    if (request.instruction) return { sessionId: 's-1', terminalName: 'factory-t1', action: 'instructed' as const };
    return { sessionId: 's-1', terminalName: 'factory-t1', action: 'focused' as const, focused: true };
  });
  const app = await appForTest({ directory, configuration: loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage,
    ports: { executionFactory: withExecution({ openGuideSession }) } });
  cleanups.push(() => { void app.close(); rmSync(directory, { recursive: true, force: true }); });
  const host = '127.0.0.1:4310';
  const base = { host, origin: `http://${host}`, 'content-type': 'application/json', 'x-factory-client': 'web' };
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: base, payload: {} });
  const headers = { ...base, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<SessionResponse>().csrf_token };
  const post = (payload: { new_session?: boolean; target?: GuideSessionTarget }) =>
    app.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/guide`, headers, payload });
  return { app, projectId, requests, post };
}

describe('Ações do Guia no Quadro', () => {
  it('AC-1: Triar com o Guia opens a session with the triage instruction when none is open, and sends it to the open session when one exists', async () => {
    const f = await httpFixture();
    const first = await f.post({ target: { kind: 'triage', issue_number: 42 } });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ action: 'opened', session_id: 's-1' });
    expect(f.requests[0]).toMatchObject({ newSession: false, instruction: expect.stringMatching(/\/triage.*#42|#42.*\/triage/) });

    const second = await f.post({ target: { kind: 'triage', issue_number: 43, resume: true } });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ action: 'instructed', session_id: 's-1' });
    expect(f.requests[1]).toMatchObject({ newSession: false, instruction: expect.stringMatching(/\/triage.*#43|#43.*\/triage/) });
  });

  it('AC-3: Próximo ticket sends the map and the first ticket of the frontier, and briefing allows multiple wayfinder tickets while context is comfortable', async () => {
    const f = await httpFixture();
    const res = await f.post({ target: { kind: 'next_ticket', map_number: 1, ticket_number: 12 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ action: 'opened', session_id: 's-1' });
    expect(f.requests[0]!.instruction).toContain('#1');
    expect(f.requests[0]!.instruction).toContain('#12');
    expect(f.requests[0]!.instruction).toContain('/wayfinder');
    expect(f.requests[0]!.briefing).toMatch(/mais de um ticket.*mesma sessão.*contexto.*folgado/i);
  });

  it('AC-4: Em nova sessão opens another session and sends the instruction to it', async () => {
    const f = await httpFixture();
    const first = await f.post({ target: { kind: 'triage', issue_number: 42 } });
    expect(first.json()).toMatchObject({ action: 'opened', session_id: 's-1' });
    const fresh = await f.post({ new_session: true, target: { kind: 'next_ticket', map_number: 1, ticket_number: 12 } });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json()).toMatchObject({ action: 'opened', session_id: 's-2' });
    expect(f.requests[1]).toMatchObject({ newSession: true, instruction: expect.stringContaining('#12') });
  });
});

describe('Gerar tickets', () => {
  it('AC-2: Gerar tickets sends the /to-tickets instruction with the Spec reference to the open session, or opens one with it; Em nova sessão opens another', async () => {
    const f = await httpFixture();
    const first = await f.post({ target: { kind: 'generate_tickets', issue_number: 162 } });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ action: 'opened', session_id: 's-1' });
    const instruction = f.requests[0]!.instruction!;
    expect(instruction).toContain('/to-tickets na Spec #162');
    expect(instruction).toContain('sub-issues da Spec #162');
    const { briefing } = f.requests[0]!;
    expect(briefing).toMatch(/\/to-tickets.*sub-issue da Spec.*bloqueios nativos.*Status Backlog.*ready-for-agent \(ou ready-for-human/);

    const second = await f.post({ target: { kind: 'generate_tickets', issue_number: 163 } });
    expect(second.json()).toMatchObject({ action: 'instructed', session_id: 's-1' });
    expect(f.requests[1]!.instruction).toContain('Spec #163');

    const fresh = await f.post({ new_session: true, target: { kind: 'generate_tickets', issue_number: 162 } });
    expect(fresh.json()).toMatchObject({ action: 'opened' });
    expect(f.requests[2]).toMatchObject({ newSession: true, instruction });
  });
});

describe('Iniciar projeto', () => {
  it('AC-3: Iniciar projeto opens a new session even with another open, and the first instruction is the /grill-with-docs interview with the /wayfinder hand-off', async () => {
    const f = await httpFixture();
    const open = await f.post({});
    expect(open.json()).toMatchObject({ action: 'opened', session_id: 's-1' });
    const started = await f.post({ new_session: true, target: { kind: 'start_project' } });
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json()).toMatchObject({ action: 'opened', session_id: 's-2' });
    expect(f.requests[1]).toMatchObject({ newSession: true, instruction: expect.stringContaining('/grill-with-docs') });
    expect(f.requests[1]!.instruction).toContain('/wayfinder');
  });
});
