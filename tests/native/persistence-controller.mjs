// @ts-check
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import Database from 'better-sqlite3';
import { persistenceReferenceSnapshot } from './persistence-references.mjs';
import { loadConfiguration } from '../../dist/apps/controller/src/config.js';
import { createApp } from '../../dist/apps/controller/src/http/app.js';
import { composeController } from '../../dist/apps/controller/src/composition.js';
import { acquireControllerLock, openStorage } from '../../dist/apps/controller/src/modules/storage/index.js';
import { createGitHub } from '../../dist/apps/controller/src/modules/github/index.js';
import { createWorkspaces } from '../../dist/apps/controller/src/modules/workspaces/index.js';
import { createEnvironmentRecovery } from '../../dist/apps/controller/src/modules/workspaces/recovery.js';
import { createProjectStorageInspector } from '../../dist/apps/controller/src/modules/workspaces/project-storage.js';
import { createDeliveryDiff } from '../../dist/apps/controller/src/modules/workspaces/diff.js';
import { createRetainedVerifier } from '../../dist/apps/controller/src/modules/workspaces/retention.js';
import { createPreparations } from '../../dist/apps/controller/src/modules/projects/index.js';
import { createExecution } from '../../dist/apps/controller/src/modules/execution/index.js';
import { createPipeline } from '../../dist/apps/controller/src/modules/pipeline/index.js';

// Explicit test composition of compiled controller modules. IPC is test control;
// HTTP routes, SQLite, controller lock, recovery and diff reads are real.
// No host/keyring attestation, provider, production executor or capture is claimed.
/** @param {number} index */
function argument(index) { const value = process.argv[index]; assert(value); return value; }
const directory = resolve(argument(2));
const attemptId = argument(3); const deliveryId = argument(4);
assert(process.send);
let canonicalization = 'real';
/** @type {(path: string) => Promise<string>} */
let canonicalize = path => realpath(path);
try { await realpath(directory); } catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
  canonicalization = 'controlled_after_EPERM'; canonicalize = async path => path;
}
/** @type {string[]} */
const gitCommands = [];
/** @type {{command: string, exitCode: number, diagnostic: string} | null} */
let gitFailure = null;
/** Local fixture only. A read-only Git adapter, never an authorized GitHub CLI context.
 * @type {import('../../apps/controller/src/modules/workspaces/git.js').GitReader}
 */
const git = async (cwd, args, input) => {
  const location = relative(directory, cwd);
  assert(location && !location.startsWith('..') && !isAbsolute(location));
  // Git only reads the attempt's managed storage (retained history and workspace), resolved like production does.
  const managed = relative(directory, await resolveFixtureRoot(attemptId));
  assert(location === managed || location.startsWith(managed + sep));
  const commands = ['rev-parse', 'rev-list', 'for-each-ref', 'fsck', 'ls-tree', 'hash-object', 'ls-files', 'diff', 'cat-file'];
  const command = args.find(arg => commands.includes(arg));
  assert(command && !args.some(arg => ['-w', '--force', '-f', '--hard'].includes(arg)));
  gitCommands.push(command);
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG_(?:COUNT|KEY_.*|VALUE_.*|PARAMETERS))$/.test(key)) delete env[key];
  }
  return await new Promise((resolveResult, reject) => {
    const child = execFile('git', ['--no-optional-locks', '--no-lazy-fetch', ...args], {
      cwd, env, shell: false, timeout: 15_000, maxBuffer: 4_194_304, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error && typeof error.code === 'number') gitFailure = { command, exitCode: error.code, diagnostic: stderr.slice(-1000) };
      if (error && (typeof error.code !== 'number' || error.killed)) reject(new Error('LOCAL_GIT_UNAVAILABLE'));
      else resolveResult({ exitCode: error && typeof error.code === 'number' ? error.code : 0, stdout });
    });
    child.stdin?.on('error', reject); child.stdin?.end(input?.input);
  });
};
const lock = acquireControllerLock(directory);
const storage = openStorage({ dataDirectory: directory });
storage.checkHealth();
const github = createGitHub();
const projectStorage = createProjectStorageInspector(directory, canonicalize, storage);
/** @param {string} attemptId @param {boolean=} allocate */
const resolveFixtureRoot = (attemptId, allocate) => projectStorage.resolveAttemptRoot(attemptId, allocate);
/** @param {string} attemptId */
const resolveFixtureWorkspace = attemptId => projectStorage.resolveAttemptWorkspace(attemptId);
const workspaces = { ...createWorkspaces({ github, dataDirectory: directory, projectStorage: storage }),
  ...createEnvironmentRecovery(directory, git, canonicalize, resolveFixtureRoot, resolveFixtureWorkspace),
  getDeliveryDiff: createDeliveryDiff(directory, git, canonicalize, resolveFixtureRoot) };
const preparations = createPreparations({ storage, github, workspaces });
const execution = createExecution({ dataDirectory: directory, persistence: storage.executionPersistence() });
const failures = /** @type {string[]} */ ([]);
const pipeline = createPipeline({ storage, preparations, execution, workspaces, observeTools: async () => [], logFailure: code => failures.push(code) });
// The compiled composition, with the fixture modules as named overrides (workspaces, preparations, pipeline) and the Execution as a port.
// The composition owns storage and lock from here on: `app.close()` closes both. Log and environment are explicit, never the process defaults.
const composition = await composeController({
  configuration: loadConfiguration({ FACTORY_DATA_DIR: directory, FACTORY_LOG_LEVEL: 'silent' }, directory), storage, lock,
  logFailure: (code, _scope) => { failures.push(code); }, logNotice: () => undefined, environment: {},
  ports: { execution }, overrides: { workspaces, preparations, pipeline },
});
const app = createApp(composition);
await app.ready();
const auditDb = new Database(join(directory, 'factory.sqlite'), { readonly: true });
const bootstrap = await app.inject({ method: 'POST', url: '/api/v1/session', headers: {
  host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'x-factory-client': 'web',
}, payload: {} });
assert.equal(bootstrap.statusCode, 200);
const headers = { host: '127.0.0.1:4310', cookie: bootstrap.cookies.map(c => `${c.name}=${c.value}`).join('; ') };
/** @type {Map<string, import('node:child_process').ChildProcess>} */
const processes = new Map();
/** @param {import('node:child_process').ChildProcess} child */
async function stop(child) {
  assert(child.pid && child.exitCode === null && child.signalCode === null);
  return await new Promise((resolveStop, reject) => {
    const timer = setTimeout(() => reject(new Error('LOCAL_PROCESS_STOP_TIMEOUT')), 5000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer); resolveStop({ pid: child.pid, exitCode, signal, closeObservedAtMs: Date.now() });
    });
    if (!child.kill('SIGKILL')) { clearTimeout(timer); reject(new Error('LOCAL_PROCESS_STOP_FAILED')); }
  });
}
/** @param {string} action */
async function handle(action) {
  const resource = storage.getResources(attemptId).entries.find(r => r.kind === 'implementation'); assert(resource);
  if (action === 'start-processes') {
    assert.equal(processes.size, 0);
    const terminalPassages = /** @type {{passageId:string}[]} */ (auditDb.prepare(`SELECT id AS passageId FROM passages WHERE attempt_id=? AND delivery_version=?
      AND role IN ('implementer','reviewer') ORDER BY role`).all(attemptId, deliveryId));
    assert.equal(terminalPassages.length, 2);
    for (const passage of terminalPassages) {
      assert(passage.passageId);
      // Owned physical probes associated with fixture passages, not Maestri terminals.
      const child = fork(new URL('./persistence-probe.mjs', import.meta.url), [], {
        cwd: await resolveFixtureWorkspace(attemptId), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      processes.set(passage.passageId, child);
      await new Promise((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error('LOCAL_PROCESS_READY_TIMEOUT')), 5000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('message', message => { clearTimeout(timer); resolveReady(message); });
      });
    }
    return [...processes].map(([passageId, child]) => ({ passageId, pid: child.pid }));
  }
  if (action === 'stop-processes') {
    storage.executionPersistence().recordCancellation(attemptId, randomUUID());
    const stops = [];
    for (const [passageId, child] of processes) {
      const observed = await stop(child);
      // Only an observed OS close permits the durable stop receipt.
      storage.executionPersistence().recordStop({ passageId }, { passageId, state: 'confirmed' });
      stops.push({ passageId, ...observed, receiptRecordedAtMs: Date.now() });
      processes.delete(passageId);
    }
    return stops;
  }
  if (action === 'plan') return await pipeline.getRemovalPlan(attemptId, resource.id);
  if (action === 'remove') {
    const plan = await pipeline.getRemovalPlan(attemptId, resource.id);
    assert(plan.view.capability.available);
    const operation = await pipeline.removeResource(attemptId, resource.id, { confirmed: true, planHash: plan.view.planHash },
      { operationId: randomUUID(), expectedRevision: plan.etag });
    await pipeline.drain(); assert.deepEqual(failures, []);
    return { operation: storage.getOperation(operation.operation_id), resources: storage.getResources(attemptId) };
  }
  if (action === 'diff') return await pipeline.getDeliveryDiff(deliveryId, {});
  if (action === 'producer-result') {
    const response = await app.inject({ url: `/api/v1/deliveries/${deliveryId}/producer-result`, headers });
    assert.equal(response.statusCode, 200);
    return { statusCode: response.statusCode, producerResult: response.json() };
  }
  if (action === 'stored-state') return { delivery: storage.getDelivery(deliveryId).delivery, review: storage.getReview(deliveryId), producerResult: storage.getProducerResult(deliveryId) };
  if (action === 'snapshot') {
    await createRetainedVerifier(directory, git, canonicalize, resolveFixtureRoot)(storage.getDelivery(deliveryId).delivery);
    const response = await app.inject({ url: `/api/v1/deliveries/${deliveryId}`, headers });
    assert.equal(response.statusCode, 200);
    const diagnostics = storage.getDiagnostics();
    const integrityCheck = auditDb.pragma('integrity_check', { simple: true });
    const foreignKeyViolations = auditDb.pragma('foreign_key_check');
    const schemaObjects = /** @type {{type:string,name:string,sql:string|null}[]} */ (auditDb.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all());
    const retiredTables = ['verification_runs','checks','artifacts'].filter(name => schemaObjects.some(object => object.type === 'table' && object.name === name));
    const deletionTargets = schemaObjects.find(object => object.type === 'table' && object.name === 'project_deletion_targets');
    if (deletionTargets && /exclusive_artifact/.test(deletionTargets.sql ?? '')) retiredTables.push('exclusive_artifact');
    return { pid: process.pid, delivery: storage.getDelivery(deliveryId).delivery, review: storage.getReview(deliveryId),
      producerResult: storage.getProducerResult(deliveryId), resources: storage.getResources(attemptId), httpStatus: response.statusCode,
      httpPayloadSha256: (await import('node:crypto')).createHash('sha256').update(response.body).digest('hex'), gitCommands: [...new Set(gitCommands)],
      persistenceReferences: persistenceReferenceSnapshot(auditDb, attemptId),
      databaseIntegrity: { integrityCheck, foreignKeyViolations, schemaVersion: diagnostics.schemaVersion, retiredTables } };
  }
  throw new Error('PROOF_ACTION_INVALID');
}
process.on('message', message => {
  assert(message && typeof message === 'object' && 'id' in message && typeof message.id === 'number' && 'action' in message && typeof message.action === 'string');
  const id = message.id;
  void handle(message.action).then(result => process.send?.({ id, result }), error => {
    process.send?.({ id, error: error instanceof Error && 'code' in error ? error.code : 'PROOF_ACTION_FAILED', gitFailure });
  });
});
process.on('disconnect', () => {
  void (async () => {
    for (const child of processes.values()) await stop(child);
    await app.close(); auditDb.close();
  })().catch(() => { process.exitCode = 1; });
});
const schemaObjects = /** @type {{type:string,name:string,sql:string|null}[]} */ (auditDb.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all());
const retiredTables = ['verification_runs','checks','artifacts'].filter(name => schemaObjects.some(object => object.type === 'table' && object.name === name));
const deletionTargets = schemaObjects.find(object => object.type === 'table' && object.name === 'project_deletion_targets');
if (deletionTargets && /exclusive_artifact/.test(deletionTargets.sql ?? '')) retiredTables.push('exclusive_artifact');
process.send({ ready: true, pid: process.pid, readyAtMs: Date.now(), canonicalization, schemaVersion: storage.getDiagnostics().schemaVersion,
  integrityCheck: auditDb.pragma('integrity_check', { simple: true }), foreignKeyViolations: auditDb.pragma('foreign_key_check'), retiredTables });
