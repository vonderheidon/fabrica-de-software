import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { ImplementerResult } from '#contracts';
import { digest } from '../../apps/controller/src/modules/execution/roles.js';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { applicationId, inspectHistory, loadSchemaRecognitionResources } from '../../apps/controller/src/modules/storage/migrations.js';
import { attemptFixture, type AttemptFixture } from '../fixtures/attempt.js';

/**
 * Installations in the field are a direct install at schema 63 (the schema `main` shipped). The Quadro migrations are unreleased, so that database
 * must reach the current schema (65, with the guide profile migration 064) in a single upgrade step, whether it was installed directly or carries the ledger up to 062.
 */
const directories: string[] = [];
const fixtures: AttemptFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
function dataDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'factory-quadro-upgrade-')); directories.push(root);
  const path = join(root, 'var', 'factory'); mkdirSync(path, { recursive: true });
  return path;
}
const schemaSql = (version: number) => readFileSync(resolve(`resources/storage/initial-schema.v${version}.sql`), 'utf8');
const settings = (db: Database.Database) => db.prepare<[], { installation_id: string; time_defaults_json: string; artifact_policy_json: string }>(
  'SELECT installation_id,time_defaults_json,artifact_policy_json FROM factory_settings').get()!;

it('pins the schema 63 that 1.0.4 shipped as the older direct install', () => {
  const resources = loadSchemaRecognitionResources();
  expect(resources.olderDirectInstallUserVersion).toBe(63);
  expect(resources.olderSchemaSha256).toBe('7c816445958ed50f9316a58a469f28d62db40d77c7683e23d4ba767198ebcb06');
  expect(resources.olderUpgradeMigrations.map(entry => entry.name)).toEqual(['063_quadro.sql', '064_guide_profile.sql', '065_project_import_setup.sql', '066_passage_skill_resource.sql', '067_flow_board_operations.sql', '068_command_target.sql']);
  expect(resources.directInstallUserVersion).toBe(69);
  expect(resources.currentLedgerUserVersion).toBe(68);
});

/** A project with an attempt, a delivery and a change_profile decision that still carries its successor Preparação, as schema 63 stored it. */
async function legacyInstallation() {
  const f = await attemptFixture(); fixtures.push(f);
  const materializeReview = vi.fn(async () => f.directory);
  const captureDelivery = vi.fn(async (input: { deliveryId: string }) => ({ gitRef: `refs/factory/deliveries/${input.deliveryId}`,
    contentIdentity: digest(input).slice(0, 40), commitSha: digest({ commit: input }).slice(0, 40), hasDelta: true, warnings: [] }));
  Object.assign(f.workspaces, { captureDelivery, materializeReview, getDeliveryDiff: vi.fn(async () => ({ entries: [], nextCursor: null, hasMore: false })) });
  const prepared = await f.prepare(); const started = await f.pipeline.startAttempt(prepared.body, prepared.context); await f.pipeline.drain();
  const attemptId = started.resource.id;
  const passage = f.persistence.getPassage({ passageId: f.storage.getAttempt(attemptId).passageId });
  const result: ImplementerResult = { formatVersion: 1, summary: 'Implemented captured scope', writesStopped: true, additionalChangesJustification: null,
    criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed integration result'] })),
    checks: [{ id: 'npm.cmd run typecheck', outcome: 'passed', evidence: 'Observed integration result' }],
    tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })) };
  f.persistence.acceptResult({ binding: passage.binding, result, sha256: digest(result) }); await f.pipeline.drain();
  await f.pipeline.close();
  const deliveryId = f.storage.getAttempt(attemptId).deliveryId!;
  const revision = f.db.prepare<[], { preparation_id: string; revision: number }>('SELECT preparation_id,revision FROM preparation_revisions LIMIT 1').get()!;
  const installationId = settings(f.db).installation_id;
  // The decision as the previous schema stored it. The binding trigger only guards new inserts and is lifted while seeding.
  const binding = f.db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_schema WHERE name='attempt_decision_binding'").get()!.sql;
  f.db.exec('DROP TRIGGER attempt_decision_binding');
  f.db.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash)
    VALUES ('decision-op',?,NULL,'attempt.decision','attempt',?,?)`).run(installationId, attemptId, 'a'.repeat(64));
  f.db.prepare(`INSERT INTO attempt_decisions(id,operation_id,attempt_id,delivery_id,block_id,block_revision,block_reason,action,authorization_json,guidance_json,
    successor_preparation_id,successor_preparation_revision,created_at_ms) VALUES ('legacy','decision-op',?,?,'block',1,'no_progress','change_profile','{}',NULL,?,?,1)`)
    .run(attemptId, deliveryId, revision.preparation_id, revision.revision);
  f.db.exec(binding);
  f.storage.close();

  // Rewind a copy of that database to the schema 63 of main: issue_settings did not exist, attempt_decisions required the successor, polling was 15 s.
  const path = dataDirectory(); const filename = join(path, 'factory.sqlite');
  f.db.exec(`VACUUM INTO '${filename.replaceAll("'", "''")}'`);
  const db = new Database(filename);
  try {
    db.pragma('foreign_keys = OFF');
    const previous = schemaSql(63).split('\n\n').filter(statement => /^CREATE (TABLE|INDEX|TRIGGER) "?attempt_decision/u.test(statement));
    expect(previous).toHaveLength(6); expect(previous[0]).toMatch(/^CREATE TABLE/u);
    db.exec(`CREATE TEMP TABLE kept AS SELECT * FROM attempt_decisions; DROP TABLE issue_settings;
      DROP TRIGGER attempt_decision_binding; DROP TRIGGER attempt_decision_immutable; DROP TRIGGER attempt_decision_delete;
      DROP TABLE attempt_decisions; ${previous[0]!}; INSERT INTO attempt_decisions SELECT * FROM kept; DROP TABLE kept; ${previous.slice(1).join(";\n")};`);
    // Schema 64 also had no guide role: the profiles table goes back to its previous check, keeping its rows.
    const profiles = schemaSql(64).split('\n\n').filter(statement => /^CREATE (TABLE|UNIQUE INDEX|TRIGGER) execution_profiles/u.test(statement));
    expect(profiles).toHaveLength(5);
    db.exec(`CREATE TEMP TABLE kept_profiles AS SELECT * FROM execution_profiles; DROP TABLE execution_profiles;
      ${profiles.join(';\n')}; INSERT INTO execution_profiles SELECT * FROM kept_profiles; DROP TABLE kept_profiles;`);
    const imports = schemaSql(63).split('\n\n').filter(statement => /^CREATE (TABLE|INDEX|UNIQUE INDEX|TRIGGER) project_import/u.test(statement));
    db.exec(`DROP TABLE project_import_board_operations; DROP TABLE project_imports; ${imports.join(';\n')};`);
    db.exec('DROP TRIGGER passage_skill_resource_immutable; ALTER TABLE passages DROP COLUMN skill_resource_json;');
    db.exec('DROP TABLE project_flow_board_operations;');
    db.exec('ALTER TABLE operation_requests DROP COLUMN command_target_json;');
    db.pragma('journal_mode = DELETE');
    db.pragma(`application_id = ${applicationId}`);
    db.pragma('user_version = 63');
    db.prepare("UPDATE factory_settings SET time_defaults_json=json_set(time_defaults_json,'$.pollingIntervalMs',15000)").run();
  } finally { db.close(); }
  return { filename, path, attemptId, deliveryId, revision };
}

function snapshot(filename: string) {
  const db = new Database(filename, { readonly: true });
  try {
    return { settings: settings(db), decisions: db.prepare('SELECT * FROM attempt_decisions ORDER BY id').all(),
      attempts: db.prepare('SELECT id,revision,capture_json FROM attempts ORDER BY id').all(),
      deliveries: db.prepare('SELECT id,attempt_id,commit_sha FROM deliveries ORDER BY id').all() };
  } finally { db.close(); }
}

it('opens a schema 63 direct install carrying data at the current direct schema in one step, keeping the data', async () => {
  const legacy = await legacyInstallation();
  const check = new Database(legacy.filename);
  try { expect(inspectHistory(check)).toEqual({ kind: 'older-direct', schemaVersion: 63 }); } finally { check.close(); }
  const before = snapshot(legacy.filename);
  expect(before.decisions).toMatchObject([{ id: 'legacy', action: 'change_profile', successor_preparation_id: legacy.revision.preparation_id, successor_preparation_revision: legacy.revision.revision }]);
  expect(JSON.parse(before.settings.time_defaults_json)).toMatchObject({ pollingIntervalMs: 15_000, passageActiveTimeMs: 1_800_000 });

  openStorage({ dataDirectory: legacy.path }).close();

  const db = new Database(legacy.filename, { readonly: true });
  try {
    expect(inspectHistory(db)).toEqual({ kind: 'direct', schemaVersion: 69 });
    expect(db.pragma('user_version', { simple: true })).toBe(69);
    expect(db.prepare('SELECT count(*) AS n FROM schema_migrations').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='issue_settings'").get()).toEqual({ n: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
  const after = snapshot(legacy.filename);
  expect(after).toEqual({ ...before, settings: { ...before.settings, time_defaults_json: JSON.stringify({ ...JSON.parse(before.settings.time_defaults_json) as object, pollingIntervalMs: 30_000 }) } });
});

it('opens a schema 63 install whose ledger stops at 062 in one step, appending the Quadro and guide profile migrations', async () => {
  const legacy = await legacyInstallation();
  const resources = loadSchemaRecognitionResources();
  const db = new Database(legacy.filename);
  try {
    const insert = db.prepare('INSERT INTO schema_migrations(version,name,checksum,applied_at_ms) VALUES (?,?,?,?)');
    for (const entry of resources.historicalLedger.slice(0, 62)) insert.run(entry.version, entry.name, entry.checksum, 1);
    db.pragma('user_version = 62');
    expect(inspectHistory(db)).toEqual({ kind: 'older-ledger', schemaVersion: 62 });
  } finally { db.close(); }
  const before = snapshot(legacy.filename);

  openStorage({ dataDirectory: legacy.path }).close();

  const upgraded = new Database(legacy.filename, { readonly: true });
  try {
    expect(inspectHistory(upgraded)).toEqual({ kind: 'historical-ledger', schemaVersion: 68 });
    expect(upgraded.pragma('user_version', { simple: true })).toBe(68);
    const ledger = upgraded.prepare<[], { version: number; name: string }>('SELECT version,name FROM schema_migrations ORDER BY version').all();
    expect(ledger).toHaveLength(68);
    expect(ledger.slice(-6)).toEqual([{ version: 63, name: '063_quadro.sql' }, { version: 64, name: '064_guide_profile.sql' }, { version: 65, name: '065_project_import_setup.sql' }, { version: 66, name: '066_passage_skill_resource.sql' }, { version: 67, name: '067_flow_board_operations.sql' }, { version: 68, name: '068_command_target.sql' }]);
    expect(upgraded.pragma('foreign_key_check')).toEqual([]);
  } finally { upgraded.close(); }
  const after = snapshot(legacy.filename);
  expect(after.decisions).toEqual(before.decisions);
  expect(after.attempts).toEqual(before.attempts);
  expect(after.deliveries).toEqual(before.deliveries);
  expect(JSON.parse(after.settings.time_defaults_json)).toMatchObject({ pollingIntervalMs: 30_000, passageActiveTimeMs: 1_800_000 });
  expect(after.settings.installation_id).toBe(before.settings.installation_id);
});

it('opens a bare schema 63 direct install of main', () => {
  const path = dataDirectory(); const filename = join(path, 'factory.sqlite');
  const db = new Database(filename);
  try {
    db.pragma('foreign_keys = ON');
    db.exec(schemaSql(63));
    db.pragma(`application_id = ${applicationId}`);
    db.pragma('user_version = 63');
    db.prepare(`INSERT INTO factory_settings(id,installation_id,account_id,designated_host,projects_root,automation_enabled,time_defaults_json,artifact_policy_json,created_at_ms,updated_at_ms,revision)
      VALUES ('local',?,NULL,'host',NULL,0,?,?,1,1,1)`).run(randomUUID(),
      JSON.stringify({ formatVersion: 1, pollingIntervalMs: 15_000, passageActiveTimeMs: 1_800_000, questionTtl: { state: 'not_configured' } }),
      JSON.stringify({ formatVersion: 1, automaticDeletion: false }));
  } finally { db.close(); }

  openStorage({ dataDirectory: path }).close();

  const upgraded = new Database(filename, { readonly: true });
  try {
    expect(inspectHistory(upgraded)).toEqual({ kind: 'direct', schemaVersion: 69 });
    expect(JSON.parse(settings(upgraded).time_defaults_json)).toMatchObject({ pollingIntervalMs: 30_000 });
  } finally { upgraded.close(); }
});

it('AC-4: a schema 63 install with profiles reaches 65 keeping the profiles, the data that references them and the integrity', async () => {
  const legacy = await legacyInstallation();
  const read = (filename: string) => {
    const db = new Database(filename, { readonly: true });
    try {
      return { profiles: db.prepare('SELECT id,name,profile_type,provider,model,effort,revision,deleted_at_ms FROM execution_profiles ORDER BY id').all(),
        revisions: db.prepare('SELECT id,implementer_profile_id,reviewer_profile_id FROM project_revisions ORDER BY id').all() };
    } finally { db.close(); }
  };
  const before = read(legacy.filename);
  expect(before.profiles.length).toBeGreaterThanOrEqual(2);
  expect(before.revisions.some(row => (row as { implementer_profile_id: string | null }).implementer_profile_id !== null)).toBe(true);

  const storage = openStorage({ dataDirectory: legacy.path });
  try {
    expect(storage.getGlobalConfiguration().view.profile_counts.guide).toBe(0);
    storage.saveSettings({ operationId: randomUUID(), expectedRevision: storage.getGlobalConfiguration().etag, changes: {}, body: { changes: {},
      profile_changes: [{ action: 'create', profile: { name: 'Guia', profile_type: 'guide', executor: 'maestri-omp', provider: 'provider', model: 'model', effort: 'high', guidance: '' } }] } });
    expect(storage.getGlobalConfiguration().view.profile_counts.guide).toBe(1);
  } finally { storage.close(); }

  const db = new Database(legacy.filename, { readonly: true });
  try {
    expect(inspectHistory(db)).toEqual({ kind: 'direct', schemaVersion: 69 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  } finally { db.close(); }
  const after = read(legacy.filename);
  expect(after.profiles.filter(row => (row as { profile_type: string }).profile_type !== 'guide')).toEqual(before.profiles);
  expect(after.revisions).toEqual(before.revisions);
});
