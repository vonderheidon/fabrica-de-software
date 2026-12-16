import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyHistoricalSchemaFixture, loadMigrations } from '../../../../../tests/fixtures/historical-schema.js';
import { openStorage } from './index.js';
import { applicationId, upgradeRecognizedSchema } from './migrations.js';
import { seedSettings } from './settings.js';

const directories: string[] = [];
function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'factory-storage-upgrade-'));
  directories.push(value);
  mkdirSync(join(value, 'var', 'factory'), { recursive: true });
  return value;
}
function seedDirect(db: Database.Database, version: 63 | 64 | 65 | 66 | 67 | 68 | 69): void {
  db.pragma('foreign_keys = ON');
  db.exec(readFileSync(resolve(`resources/storage/initial-schema.v${version}.sql`), 'utf8'));
  db.pragma(`application_id = ${applicationId}`);
  db.pragma(`user_version = ${version}`);
  seedSettings(db);
}
const schemaObjects = (db: Database.Database, name: string) => db.prepare<[string, string], { type: string; name: string; sql: string | null }>(
  'SELECT type,name,sql FROM sqlite_schema WHERE name=? OR tbl_name=? ORDER BY type,name').all(name, name);
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const pollingInterval = (db: Database.Database) => JSON.parse(db.prepare<[], { time_defaults_json: string }>('SELECT time_defaults_json FROM factory_settings').get()!.time_defaults_json) as Record<string, unknown>;
/** The consolidated migration script itself, on a direct schema 63 install: the runner's foreign-key check would flag rows seeded without their parents. */
const migrate063 = (db: Database.Database) => db.exec(readFileSync(resolve('resources/storage/063_quadro.sql'), 'utf8'));
const setPolling = (db: Database.Database, value: number) => db.prepare("UPDATE factory_settings SET time_defaults_json=json_set(time_defaults_json,'$.pollingIntervalMs',?)").run(value);

describe('migration 063 Quadro: default polling interval', () => {
  it('migrates an install holding the old default of 15000 to 30000, keeping the other time defaults', () => {
    const db = new Database(':memory:');
    try {
      seedDirect(db, 63); setPolling(db, 15_000);
      const before = pollingInterval(db);
      migrate063(db);
      expect(pollingInterval(db)).toEqual({ ...before, pollingIntervalMs: 30_000 });
    } finally { db.close(); }
  });

  it('keeps a customized polling interval', () => {
    const db = new Database(':memory:');
    try {
      seedDirect(db, 63); setPolling(db, 20_000);
      migrate063(db);
      expect(pollingInterval(db).pollingIntervalMs).toBe(20_000);
    } finally { db.close(); }
  });
});

const decisionInsert = `INSERT INTO attempt_decisions(id,operation_id,attempt_id,delivery_id,block_id,block_revision,block_reason,action,authorization_json,guidance_json,
  successor_preparation_id,successor_preparation_revision,created_at_ms) VALUES (?,?,'attempt','delivery','block',1,'no_progress','change_profile','{}',NULL,?,?,1)`;

describe('migration 063 Quadro: content', () => {
  /** A direct schema 63 install holding a decision as it was stored: the binding trigger is lifted only while seeding, parents are absent. */
  function seed63(): Database.Database {
    const db = new Database(':memory:');
    seedDirect(db, 63);
    db.pragma('foreign_keys = OFF');
    const trigger = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_schema WHERE name='attempt_decision_binding'").get()!.sql;
    db.exec('DROP TRIGGER attempt_decision_binding');
    db.prepare(decisionInsert).run('old', 'op-old', 'preparation-1', 1);
    db.exec(trigger);
    return db;
  }

  it('keeps a change_profile decision with its successor and accepts new ones without it', () => {
    const db = seed63();
    try {
      const before = db.prepare('SELECT * FROM attempt_decisions').all();
      migrate063(db);
      expect(db.prepare('SELECT * FROM attempt_decisions').all()).toEqual(before);
      expect(before).toMatchObject([{ id: 'old', successor_preparation_id: 'preparation-1', successor_preparation_revision: 1 }]);
      db.exec('DROP TRIGGER attempt_decision_binding');
      db.prepare(decisionInsert).run('new', 'op-new', null, null);
      expect(db.prepare('SELECT successor_preparation_id AS id, successor_preparation_revision AS revision FROM attempt_decisions WHERE id=?').get('new'))
        .toEqual({ id: null, revision: null });
      expect(() => db.prepare(decisionInsert).run('half', 'op-half', 'preparation-1', null)).toThrow('CHECK constraint failed');
    } finally { db.close(); }
  });

  it('advances the schema 63 ledger through migrations 064 to 067 without losing earlier entries', () => {
    const legacy = new Database(':memory:');
    legacy.pragma('foreign_keys = ON');
    applyHistoricalSchemaFixture(legacy, loadMigrations().slice(0, 63), () => seedSettings(legacy));
    const before = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
    try {
      expect(upgradeRecognizedSchema(legacy)).toEqual({ kind: 'historical-ledger', schemaVersion: 68 });
      expect(legacy.pragma('user_version', { simple: true })).toBe(68);
      const ledger = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
      expect(ledger).toHaveLength(68);
      expect(ledger.slice(0, 63)).toEqual(before);
      expect(ledger.slice(63)).toMatchObject([{ version: 64, name: '064_guide_profile.sql' }, { version: 65, name: '065_project_import_setup.sql' }, { version: 66, name: '066_passage_skill_resource.sql' }, { version: 67, name: '067_flow_board_operations.sql' }, { version: 68, name: '068_command_target.sql' }]);
      expect(legacy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(legacy.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally { legacy.close(); }
  });

  it('upgrades a direct schema 63 through 063 to 067 to the same issue_settings, attempt_decisions, profiles and project_imports as a fresh install, without ledger rows', () => {
    const upgraded = new Database(':memory:'); const fresh = new Database(':memory:');
    try {
      seedDirect(upgraded, 63);
      expect(upgradeRecognizedSchema(upgraded)).toEqual({ kind: 'direct', schemaVersion: 69 });
      expect(upgraded.pragma('user_version', { simple: true })).toBe(69);
      fresh.exec(readFileSync(resolve('resources/storage/initial-schema.v69.sql'), 'utf8'));
      for (const name of ['issue_settings', 'attempt_decisions', 'execution_profiles', 'project_imports', 'project_import_board_operations', 'project_flow_board_operations', 'operation_requests']) expect(schemaObjects(upgraded, name)).toEqual(schemaObjects(fresh, name));
      expect(schemaObjects(upgraded, 'issue_settings')).toHaveLength(2);
      expect(schemaObjects(upgraded, 'attempt_decisions').filter(item => item.type === 'trigger')).toHaveLength(3);
      expect(upgraded.prepare('SELECT * FROM schema_migrations').all()).toEqual([]);
      expect(upgraded.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally { upgraded.close(); fresh.close(); }
  });

  it('advances the schema 62 ledger through migrations 063 to 067 without losing earlier entries', () => {
    const legacy = new Database(':memory:');
    legacy.pragma('foreign_keys = ON');
    applyHistoricalSchemaFixture(legacy, loadMigrations().slice(0, 62), () => seedSettings(legacy));
    const before = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
    try {
      expect(upgradeRecognizedSchema(legacy)).toEqual({ kind: 'historical-ledger', schemaVersion: 68 });
      expect(legacy.pragma('user_version', { simple: true })).toBe(68);
      const ledger = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
      expect(ledger).toHaveLength(68);
      expect(ledger.slice(0, 62)).toEqual(before);
      expect(ledger.slice(62)).toMatchObject([{ version: 63, name: '063_quadro.sql' }, { version: 64, name: '064_guide_profile.sql' }, { version: 65, name: '065_project_import_setup.sql' }, { version: 66, name: '066_passage_skill_resource.sql' }, { version: 67, name: '067_flow_board_operations.sql' }, { version: 68, name: '068_command_target.sql' }]);
      expect(legacy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { legacy.close(); }
  });

  it('refuses a schema newer than the current without modifying its database file', () => {
    const install = directory(); const dataDirectory = join(install, 'var', 'factory');
    const filename = join(dataDirectory, 'factory.sqlite'); const legacy = new Database(filename);
    seedDirect(legacy, 69); legacy.pragma('user_version = 70'); legacy.close();
    const before = readFileSync(filename);
    expect(() => openStorage({ dataDirectory })).toThrowError(expect.objectContaining({ code: 'DATABASE_NEWER_THAN_APPLICATION' }));
    expect(readFileSync(filename)).toEqual(before);
  });

  it('AC-2: migration 068 adds the command target to a schema 68 install and its old command events stay readable, without an issue', () => {
    const install = directory(); const dataDirectory = join(install, 'var', 'factory');
    const filename = join(dataDirectory, 'factory.sqlite'); const legacy = new Database(filename);
    seedDirect(legacy, 68);
    expect(schemaObjects(legacy, 'operation_requests')[0]!.sql).not.toContain('command_target_json');
    const installation = legacy.prepare<[], { installation_id: string }>('SELECT installation_id FROM factory_settings').get()!.installation_id;
    const operationId = '11111111-1111-4111-8111-111111111111'; const projectId = '22222222-2222-4222-8222-222222222222';
    legacy.prepare(`INSERT INTO operation_requests(operation_id,installation_id,account_id,operation_kind,resource_type,resource_id,request_hash,expected_revision_json,receipt_json)
      VALUES (?,?,NULL,'issue.status','project',?,?,NULL,NULL)`).run(operationId, installation, projectId, 'a'.repeat(64));
    legacy.prepare(`INSERT INTO events(entity_type,entity_id,operation_id,event_type,entity_revision,facts_json,occurred_at_ms)
      VALUES ('project',?,?,'issue.status.moved',1,'{}',1)`).run(projectId, operationId);
    legacy.close();

    const storage = openStorage({ dataDirectory });
    try {
      const [event] = storage.getEvents({ limit: '10' }).items;
      expect(event).toMatchObject({ eventType: 'issue.status.moved', operationId });
      expect(event!.context).toEqual({});
    } finally { storage.close(); }
    const upgraded = new Database(filename, { readonly: true });
    try {
      expect(upgraded.pragma('user_version', { simple: true })).toBe(69);
      expect(upgraded.prepare('SELECT command_target_json FROM operation_requests WHERE operation_id=?').get(operationId)).toEqual({ command_target_json: null });
    } finally { upgraded.close(); }
  });

  it('seeds a fresh install with the 30 s polling interval', () => {
    const db = new Database(':memory:');
    try {
      db.exec(readFileSync(resolve('resources/storage/initial-schema.v69.sql'), 'utf8'));
      seedSettings(db);
      expect(pollingInterval(db).pollingIntervalMs).toBe(30_000);
    } finally { db.close(); }
  });
});

describe('schema 60 project imports', () => {
  it('keeps identity and terminal states of an import immutable, allowing only the failed cleanup update', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = OFF');
      db.exec(readFileSync(resolve('resources/storage/initial-schema.v69.sql'), 'utf8'));
      const insert = db.prepare(`INSERT INTO project_imports(id,operation_id,installation_id,name,repository_url,projects_root,destination,step,state,created_at_ms,updated_at_ms)
        VALUES (?,?,'installation','name','https://github.com/o/r','C:/root',?,'repository','accepted',1,1)`);
      insert.run('a', 'op-a', 'C:/root/r');
      expect(() => insert.run('b', 'op-b', 'c:/ROOT/R')).toThrow(/UNIQUE/u);
      expect(() => db.prepare("UPDATE project_imports SET name='x',revision=2 WHERE id='a'").run()).toThrow('IMMUTABLE_PROJECT_IMPORT');
      expect(() => db.prepare("UPDATE project_imports SET step='clone' WHERE id='a'").run()).toThrow('IMMUTABLE_PROJECT_IMPORT');
      db.prepare("UPDATE project_imports SET step='clone',state='running',created_directory_identity='1:2:3',revision=2 WHERE id='a'").run();
      expect(() => db.prepare("UPDATE project_imports SET created_directory_identity='9',revision=3 WHERE id='a'").run()).toThrow('IMMUTABLE_PROJECT_IMPORT');
      db.prepare("UPDATE project_imports SET state='failed',diagnostic='IMPORT_CLONE_FAILED',cleanup='failed',revision=3 WHERE id='a'").run();
      expect(() => db.prepare("UPDATE project_imports SET diagnostic='OTHER',revision=4 WHERE id='a'").run()).toThrow('IMMUTABLE_PROJECT_IMPORT');
      db.prepare("UPDATE project_imports SET cleanup='removed',revision=4 WHERE id='a'").run();
      expect(() => db.prepare("UPDATE project_imports SET cleanup='failed',revision=5 WHERE id='a'").run()).toThrow('IMMUTABLE_PROJECT_IMPORT');
      insert.run('c', 'op-c', 'C:/root/r');
      expect(() => db.prepare("UPDATE project_imports SET state='failed',revision=2 WHERE id='c'").run()).toThrow(/CHECK/u);
    } finally { db.close(); }
  });
});
