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
function seedDirect(db: Database.Database, version: 63 | 64): void {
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

describe('schema 65 issue settings', () => {
  it('upgrades a direct schema 64 install to the same issue_settings table as a fresh install, without ledger rows', () => {
    const upgraded = new Database(':memory:'); const fresh = new Database(':memory:');
    try {
      seedDirect(upgraded, 64);
      expect(schemaObjects(upgraded, 'issue_settings')).toEqual([]);
      expect(upgradeRecognizedSchema(upgraded)).toEqual({ kind: 'direct', schemaVersion: 65 });
      expect(upgraded.pragma('user_version', { simple: true })).toBe(65);
      fresh.exec(readFileSync(resolve('resources/storage/initial-schema.v65.sql'), 'utf8'));
      expect(schemaObjects(upgraded, 'issue_settings')).toHaveLength(2);
      expect(schemaObjects(upgraded, 'issue_settings')).toEqual(schemaObjects(fresh, 'issue_settings'));
      expect(upgraded.prepare('SELECT * FROM schema_migrations').all()).toEqual([]);
      expect(upgraded.pragma('foreign_key_check')).toEqual([]);
    } finally { upgraded.close(); fresh.close(); }
  });

  it('advances the schema 63 ledger through migration 064 without losing earlier entries', () => {
    const legacy = new Database(':memory:');
    legacy.pragma('foreign_keys = ON');
    applyHistoricalSchemaFixture(legacy, loadMigrations().slice(0, 63), () => seedSettings(legacy));
    const before = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
    try {
      expect(upgradeRecognizedSchema(legacy)).toEqual({ kind: 'historical-ledger', schemaVersion: 64 });
      expect(legacy.pragma('user_version', { simple: true })).toBe(64);
      const ledger = legacy.prepare('SELECT version,name,checksum,applied_at_ms FROM schema_migrations ORDER BY version').all();
      expect(ledger).toHaveLength(64);
      expect(ledger.slice(0, 63)).toEqual(before);
      expect(ledger[63]).toMatchObject({ version: 64, name: '064_issue_settings.sql' });
      expect(schemaObjects(legacy, 'issue_settings')).toHaveLength(2);
      expect(legacy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { legacy.close(); }
  });

  it('refuses schema 63 without modifying its database file', () => {
    const install = directory(); const dataDirectory = join(install, 'var', 'factory');
    const filename = join(dataDirectory, 'factory.sqlite'); const legacy = new Database(filename);
    seedDirect(legacy, 63); legacy.close();
    const before = readFileSync(filename);
    expect(() => openStorage({ dataDirectory })).toThrowError(expect.objectContaining({ code: 'MIGRATION_HISTORY_INVALID' }));
    expect(readFileSync(filename)).toEqual(before);
  });

  it('seeds a fresh install with the 30 s polling interval', () => {
    const db = new Database(':memory:');
    try {
      db.exec(readFileSync(resolve('resources/storage/initial-schema.v65.sql'), 'utf8'));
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
      db.exec(readFileSync(resolve('resources/storage/initial-schema.v65.sql'), 'utf8'));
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
