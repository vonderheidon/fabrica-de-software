import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { SettingsSaved, SettingsView, type ExecutionCatalog, type ProfileChanges, type SessionResponse, type SettingsUpdate } from '#contracts';
import { loadConfiguration } from '../../apps/controller/src/config.js';
import { createAiLogin, createFileAiConnection } from '../../apps/controller/src/modules/execution/index.js';
import { openStorage, type Storage } from '../../apps/controller/src/modules/storage/index.js';
import { applicationId, inspectHistory, loadSchemaRecognitionResources } from '../../apps/controller/src/modules/storage/migrations.js';
import { appForTest, withExecution } from '../fixtures/composition.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function newVolume(): string {
  const directory = mkdtempSync(join(tmpdir(), 'factory-guide-profile-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function freshStorage(): { storage: Storage; directory: string } {
  const directory = newVolume();
  const storage = openStorage({ dataDirectory: directory });
  cleanups.push(() => storage.close());
  return { storage, directory };
}
function saveProfiles(storage: Storage, changes: ProfileChanges) {
  return storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag,
    body: { changes: {}, profile_changes: changes }, changes: {} });
}
const create = (name: string, profile_type: 'implementer' | 'reviewer' | 'guide', model = 'model-a', effort: string | null = 'high'): ProfileChanges[number] =>
  ({ action: 'create', profile: { name, profile_type, executor: 'maestri-omp', provider: 'anthropic', model, effort, guidance: '' } });

it('AC-4: the guide profile is created, listed and edited like the others', () => {
  const { storage } = freshStorage();
  saveProfiles(storage, [create('Implementador', 'implementer'), create('Revisor', 'reviewer'), create('Guia', 'guide')]);
  const listed = storage.getGlobalConfiguration().view;
  expect(listed.profiles.filter(profile => profile.profile_type === 'guide').map(profile => profile.name)).toEqual(['Guia']);
  expect(listed.profile_counts).toEqual({ all: 3, implementer: 1, reviewer: 1, guide: 1 });
  expect(Value.Check(SettingsView, listed)).toBe(true);

  const guide = listed.profiles.find(profile => profile.profile_type === 'guide')!;
  saveProfiles(storage, [{ action: 'update', id: guide.id, changes: { model: 'model-b', effort: 'low' } }]);
  expect(storage.getGlobalConfiguration().view.profiles.find(profile => profile.id === guide.id)).toMatchObject({ profile_type: 'guide', model: 'model-b', effort: 'low', revision: 2 });

  // The role of an existing profile can also be changed to and from the guide.
  const reviewer = listed.profiles.find(profile => profile.profile_type === 'reviewer')!;
  saveProfiles(storage, [{ action: 'update', id: reviewer.id, changes: { profile_type: 'guide' } }]);
  expect(storage.getGlobalConfiguration().view.profile_counts).toMatchObject({ reviewer: 0, guide: 2 });
});

it('AC-4: an install on the previous schema receives the guide role and keeps its profiles and the references to them', () => {
  const resources = loadSchemaRecognitionResources();
  expect(resources.previousDirectInstallUserVersion).toBe(64);
  expect(resources.directInstallUserVersion).toBe(65);
  const directory = newVolume(); mkdirSync(directory, { recursive: true });
  const filename = join(directory, 'factory.sqlite');
  const old = new Database(filename);
  try {
    old.pragma('foreign_keys = ON');
    old.exec(readFileSync(resolve('resources/storage/initial-schema.v64.sql'), 'utf8'));
    old.pragma(`application_id = ${applicationId}`);
    old.pragma('user_version = 64');
    old.prepare(`INSERT INTO factory_settings(id,installation_id,account_id,designated_host,projects_root,automation_enabled,time_defaults_json,artifact_policy_json,created_at_ms,updated_at_ms,revision)
      VALUES ('local',?,NULL,'host',NULL,0,?,?,1,1,1)`).run(randomUUID(),
      JSON.stringify({ formatVersion: 1, pollingIntervalMs: 30_000, passageActiveTimeMs: 1_800_000, questionTtl: { state: 'not_configured' } }),
      JSON.stringify({ formatVersion: 1, automaticDeletion: false }));
    old.prepare(`INSERT INTO execution_profiles(id,name,profile_type,name_key,executor,provider,model,effort,guidance,revision,created_at_ms,updated_at_ms,deleted_at_ms,composition_version)
      VALUES ('00000000-0000-4000-8000-000000000001','Impl','implementer','impl','maestri-omp','anthropic','model-a','high','',1,1,1,NULL,NULL)`).run();
    old.transaction(() => {
      old.pragma('defer_foreign_keys = ON');
      old.prepare(`INSERT INTO projects(id,account_id,name,current_revision_id,revision,created_at_ms,updated_at_ms) VALUES ('00000000-0000-4000-8000-0000000000a1',NULL,'P','00000000-0000-4000-8000-0000000000b1',1,1,1)`).run();
      old.prepare(`INSERT INTO project_revisions(id,project_id,revision_number,source_kind,source_location,base_branch,status_options_json,implementer_profile_id,queue_order_json,guidance,origin_notes_json,created_at_ms)
        VALUES ('00000000-0000-4000-8000-0000000000b1','00000000-0000-4000-8000-0000000000a1',1,'local','/projetos/p','main','{}','00000000-0000-4000-8000-000000000001','{"useBoardPosition":false}','','[]',1)`).run();
    })();
    expect(inspectHistory(old)).toEqual({ kind: 'previous-direct', schemaVersion: 64 });
  } finally { old.close(); }

  const storage = openStorage({ dataDirectory: directory });
  try {
    expect(storage.getGlobalConfiguration().view.profiles).toMatchObject([{ id: '00000000-0000-4000-8000-000000000001', name: 'Impl', profile_type: 'implementer', revision: 1 }]);
    saveProfiles(storage, [create('Guia', 'guide')]);
    expect(storage.getGlobalConfiguration().view.profile_counts).toEqual({ all: 2, implementer: 1, reviewer: 0, guide: 1 });
  } finally { storage.close(); }

  const upgraded = new Database(filename, { readonly: true });
  try {
    expect(inspectHistory(upgraded)).toEqual({ kind: 'direct', schemaVersion: 65 });
    expect(upgraded.pragma('foreign_key_check')).toEqual([]);
    expect(upgraded.prepare('SELECT implementer_profile_id FROM project_revisions').all()).toEqual([{ implementer_profile_id: '00000000-0000-4000-8000-000000000001' }]);
    // A fresh install and an upgraded one end with the same schema.
    const fresh = new Database(':memory:');
    try {
      fresh.exec(resources.schemaSql);
      const objects = (db: Database.Database) => db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name LIKE 'execution_profiles%' OR tbl_name='execution_profiles' ORDER BY type,name").all();
      expect(objects(upgraded)).toEqual(objects(fresh));
    } finally { fresh.close(); }
  } finally { upgraded.close(); }
});

it('AC-3: the first setup is not complete without a guide profile', () => {
  const { storage } = freshStorage();
  const link = (accountId: string) => storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, changes: {},
    body: { changes: {}, account_binding: { action: 'bind', account_id: accountId } }, account: { id: accountId, login: 'student' } });
  link('ACCOUNT_guide');
  storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag,
    body: { changes: { projects_root: '/projetos' } }, changes: { projects_root: '/projetos' } });
  saveProfiles(storage, [create('Implementador', 'implementer'), create('Revisor', 'reviewer')]);

  const incomplete = storage.getGlobalConfiguration().view.onboarding;
  expect(incomplete.first_incomplete_step).toBe('profiles');
  expect(incomplete.prerequisites.map(item => item.code)).toEqual(['GUIDE_PROFILE_REQUIRED']);
  const complete = () => storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, changes: {},
    body: { changes: {}, onboarding_changes: { complete: true } }, onboardingValidation: { accountId: 'ACCOUNT_guide', projectsRoot: '/projetos' } });
  expect(complete).toThrowError(expect.objectContaining({ code: 'ONBOARDING_PROFILES_REQUIRED' }));
  expect(storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toBeNull();

  saveProfiles(storage, [create('Guia', 'guide')]);
  expect(storage.getGlobalConfiguration().view.onboarding).toMatchObject({ first_incomplete_step: null, prerequisites: [] });
  complete();
  expect(storage.getGlobalConfiguration().view.onboarding.completed_at_ms).toEqual(expect.any(Number));
});

it('AC-5: an install that already finished the setup asks for a guide profile without reopening the setup', () => {
  const { storage, directory } = freshStorage();
  saveProfiles(storage, [create('Implementador', 'implementer'), create('Revisor', 'reviewer')]);
  const raw = new Database(join(directory, 'factory.sqlite'));
  try { raw.prepare("UPDATE factory_settings SET onboarding_completed_at_ms=123 WHERE id='local'").run(); } finally { raw.close(); }

  // The setup stays finished and nothing is pending for the pipeline; the count is what asks for the guide profile.
  const view = storage.getGlobalConfiguration().view;
  expect(view.onboarding).toMatchObject({ completed_at_ms: 123, first_incomplete_step: null, prerequisites: [] });
  expect(view.profile_counts).toEqual({ all: 2, implementer: 1, reviewer: 1, guide: 0 });
  saveProfiles(storage, [create('Guia', 'guide')]);
  expect(storage.getGlobalConfiguration().view.profile_counts.guide).toBe(1);
});

const host = '127.0.0.1:4310', origin = `http://${host}`;
const catalog: ExecutionCatalog = { state: 'loaded', executor: 'maestri-omp', executor_version: 'fixture', observed_at_ms: 1, models: [
  { provider: 'openai-codex', provider_name: 'ChatGPT', model: 'gpt-fixture', model_name: 'GPT', efforts: ['low', 'high'] },
  { provider: 'anthropic', provider_name: 'Claude', model: 'claude-main', model_name: 'Claude main', efforts: ['low', 'medium', 'high'] },
  { provider: 'anthropic', provider_name: 'Claude', model: 'claude-plain', model_name: 'Claude plain', efforts: [] },
] };

function fakeOmp() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.emit('close', null, 'SIGTERM'); return true; }) });
  return { child: child as unknown as ChildProcessWithoutNullStreams, exit: (code: number) => child.emit('close', code, null) };
}

async function boot() {
  const directory = newVolume();
  const storage = openStorage({ dataDirectory: directory });
  const processes: ReturnType<typeof fakeOmp>[] = [];
  const login = createAiLogin({ executable: join(tmpdir(), 'omp'), cwd: directory, environment: {}, relayAddress: '127.0.0.1',
    connection: createFileAiConnection(join(directory, 'ai-connection.json')),
    spawnProcess: () => { const omp = fakeOmp(); processes.push(omp); return omp.child; } });
  const app = await appForTest({ configuration: loadConfiguration({ FACTORY_LOG_LEVEL: 'silent' }, directory), storage,
    ports: { aiLogin: login, executionFactory: withExecution({ getCatalog: async () => structuredClone(catalog) }) } });
  cleanups.push(() => app.close());
  const session = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { host, origin, 'content-type': 'application/json', 'x-factory-client': 'web' }, payload: {} });
  const headers = { host, origin, cookie: String(session.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': session.json<SessionResponse>().csrf_token, 'content-type': 'application/json' };
  const put = (body: SettingsUpdate) => app.inject({ method: 'PUT', url: '/api/v1/settings', payload: body,
    headers: { ...headers, 'if-match': storage.getGlobalConfiguration().etag, 'idempotency-key': randomUUID() } });
  const connect = async (provider: 'claude' | 'chatgpt') => {
    const started = await app.inject({ method: 'POST', url: '/api/v1/ai-login', headers, payload: { provider } });
    expect(started.statusCode, started.body).toBe(200);
    processes.at(-1)!.exit(0);
  };
  return { app, storage, put, connect };
}

it('AC-1: connecting the provider creates the implementer, reviewer and guide profiles, the guide with the implementer model', async () => {
  const f = await boot();
  expect(f.storage.getGlobalConfiguration().view.profile_counts.all).toBe(0);
  await f.connect('claude');
  await vi.waitFor(() => expect(f.storage.getGlobalConfiguration().view.profile_counts).toEqual({ all: 3, implementer: 1, reviewer: 1, guide: 1 }));
  const profiles = f.storage.getGlobalConfiguration().view.profiles;
  const byType = Object.fromEntries(profiles.map(profile => [profile.profile_type, profile]));
  expect(profiles.map(profile => profile.provider)).toEqual(['anthropic', 'anthropic', 'anthropic']);
  expect(byType.implementer).toMatchObject({ name: 'Implementador', model: 'claude-main', effort: 'high' });
  expect(byType.guide).toMatchObject({ name: 'Guia', model: byType.implementer!.model, effort: byType.implementer!.effort });
  expect(byType.reviewer).toMatchObject({ name: 'Revisor' });
  expect(f.storage.getGlobalConfiguration().view.onboarding.prerequisites.map(item => item.code)).not.toContain('GUIDE_PROFILE_REQUIRED');
});

it('AC-1: connecting again does not duplicate profiles and recreates only a missing role', async () => {
  const f = await boot();
  await f.connect('claude');
  await vi.waitFor(() => expect(f.storage.getGlobalConfiguration().view.profile_counts.all).toBe(3));
  const guide = f.storage.getGlobalConfiguration().view.profiles.find(profile => profile.profile_type === 'guide')!;
  saveProfiles(f.storage, [{ action: 'delete', id: guide.id }]);
  await f.connect('claude');
  await vi.waitFor(() => expect(f.storage.getGlobalConfiguration().view.profile_counts).toEqual({ all: 3, implementer: 1, reviewer: 1, guide: 1 }));
});

it('AC-2: model and effort of each of the three profiles can be changed', async () => {
  const f = await boot();
  await f.connect('claude');
  await vi.waitFor(() => expect(f.storage.getGlobalConfiguration().view.profile_counts.all).toBe(3));
  for (const profile of f.storage.getGlobalConfiguration().view.profiles) {
    const response = await f.put({ changes: {}, profile_changes: [{ action: 'update', id: profile.id, changes: { model: 'claude-main', effort: 'low' } }] });
    expect(response.statusCode, response.body).toBe(200);
    expect(Value.Check(SettingsSaved, response.json())).toBe(true);
  }
  expect(f.storage.getGlobalConfiguration().view.profiles.map(profile => [profile.profile_type, profile.model, profile.effort]).sort()).toEqual([
    ['guide', 'claude-main', 'low'], ['implementer', 'claude-main', 'low'], ['reviewer', 'claude-main', 'low']]);
  const plain = f.storage.getGlobalConfiguration().view.profiles.find(profile => profile.profile_type === 'guide')!;
  const changed = await f.put({ changes: {}, profile_changes: [{ action: 'update', id: plain.id, changes: { model: 'claude-plain', effort: null } }] });
  expect(changed.statusCode, changed.body).toBe(200);
});

it('AC-3: the HTTP completion is refused with a clear reason while the guide profile is missing', async () => {
  const f = await boot();
  saveProfiles(f.storage, [create('Implementador', 'implementer'), create('Revisor', 'reviewer')]);
  const response = await f.put({ changes: {}, onboarding_changes: { complete: true } });
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json()).toMatchObject({ code: 'ONBOARDING_PROFILES_REQUIRED', facts: { guide_profiles: 0 } });
});
