import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImplementerResult, PassageBinding, PassageResult } from '#contracts';
import { openStorage } from '../../apps/controller/src/modules/storage/index.js';
import { createMaestriOmp } from '../../apps/controller/src/modules/execution/adapters/maestri-omp/adapter.js';
import type { ChannelCallbacks } from '../../apps/controller/src/modules/execution/adapters/maestri-omp/channel.js';
import { digest, loadRoleResources } from '../../apps/controller/src/modules/execution/roles.js';
import { attemptBase, attemptFixture, complete, composeAttemptFixture, type AttemptFixture } from '../fixtures/attempt.js';

const fixtures: AttemptFixture[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.close(); });
async function fixture() {
  const f = await attemptFixture(); fixtures.push(f); const c = await f.prepare();
  const op = await f.pipeline.startAttempt(c.body, c.context); await f.pipeline.drain();
  const status = f.storage.getAttempt(op.resource.id); const handle = { passageId: status.passageId };
  const binding = f.persistence.getPassage(handle).binding;
  const result: ImplementerResult = { formatVersion: 1, summary: 'Implementação concluída 😀', writesStopped: true,
    criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed check'] })), checks: [],
    tddProofs: [
      { criterionId: 'ac-1', kind: 'tdd', testCommand: 'npx vitest run ac1', redOutput: 'FAIL ac-1', greenOutput: 'PASS ac-1' },
      { criterionId: 'ac-2', kind: 'non_code', justification: 'Critério documental sem código.' },
    ] };
  const accept = (value: PassageResult = result, link: PassageBinding = binding) => f.persistence.acceptResult({ binding: link, result: value, sha256: digest(value) });
  return { ...f, status, handle, binding, result, accept };
}
describe('durable official results', () => {
  it.each([
    { version: 'omp/18.11.1', compatible: true },
    { version: 'omp/18.11.2', compatible: false },
  ])('compares captured OMP versions without the CLI prefix while rejecting actual changes ($version)', async ({ version, compatible }) => {
    const f = await attemptFixture(); fixtures.push(f);
    f.tools.find(tool => tool.tool === 'omp')!.version = version;
    const c = await f.prepare();
    const op = await f.pipeline.startAttempt(c.body, c.context); await f.pipeline.drain();
    expect(f.storage.getAttempt(op.resource.id)).toMatchObject(compatible
      ? { phase: 'implementing', result: null }
      : { diagnostic: 'PROFILE_MISMATCH' });
    if (!compatible) expect(f.persistence.getPassage({ passageId: f.storage.getAttempt(op.resource.id).passageId }).effectiveProfile).toBeNull();
  });
  it('commits one hash, receipt, summary, criterion evidence and event before returning; duplicates retain the receipt after restart', async () => {
    const f = await fixture(); const accepted = f.accept();
    expect(f.persistence.getResult(f.handle)).toEqual(accepted);
    expect(f.db.prepare('SELECT result_hash,receipt_id FROM passage_results WHERE passage_id=?').get(f.handle.passageId)).toEqual({ result_hash: digest(f.result), receipt_id: accepted.receiptId });
    expect(f.db.prepare('SELECT count(*) AS n FROM criterion_results WHERE passage_id=?').get(f.handle.passageId)).toEqual({ n: 2 });
    expect(f.storage.getAttempt(f.status.id)).toMatchObject({ phase: 'verifying', result: null, suspension: null, resultReceiptId: accepted.receiptId });
    const cursor = f.storage.getAttempt(f.status.id).eventCursor;
    expect(f.accept()).toEqual(accepted); expect(f.storage.getAttempt(f.status.id).eventCursor).toBe(cursor);
    expect(() => f.accept({ ...f.result, summary: 'Different valid result' })).toThrow('RESULT_CONFLICT');
    f.persistence.record(f.handle, 'interrupted', 'TRACKING_LOST', 'tracking-lost');
    expect(f.persistence.getResult(f.handle)).toEqual(accepted); expect(f.accept()).toEqual(accepted);
    expect(f.storage.getAttempt(f.status.id)).toMatchObject({ phase: 'finished', result: 'interrupted', suspension: null, tracking: 'lost' });
    await f.pipeline.close(); f.storage.close();
    const reopened = openStorage({ dataDirectory: f.directory });
    try { expect(reopened.executionPersistence().getResult(f.handle)).toEqual(accepted); expect(reopened.executionPersistence().acceptResult({ binding: f.binding, result: f.result, sha256: digest(f.result) })).toEqual(accepted); }
    finally { reopened.close(); }
  });
  it.each(['duplicate', 'missing', 'unknown', 'evidence', 'schema', 'writes', 'hash', 'binding', 'path'] as const)('refuses %s without occupying result or receipt and accepts the correction', async target => {
    const f = await fixture(); const value = structuredClone(f.result); let binding = f.binding;
    if (target === 'duplicate') value.criteria[1]!.criterionId = 'ac-1';
    if (target === 'missing') value.criteria.pop();
    if (target === 'unknown') value.criteria[1]!.criterionId = 'ac-99';
    if (target === 'evidence') value.criteria[0]!.evidence = [];
    if (target === 'schema') Object.assign(value, { privateIdentity: randomUUID() });
    if (target === 'writes') Object.assign(value, { writesStopped: false });
    if (target === 'binding') binding = { ...binding, deliveryVersion: randomUUID() };
    if (target === 'path') value.declaredFiles = ['../outside'];
    const rules = { duplicate: 'criterion_ids_must_be_unique', missing: 'must_match_captured_criterion_ids',
      unknown: 'must_match_captured_criterion_ids', evidence: 'must_match_role_result_schema', schema: 'must_match_role_result_schema',
      writes: 'must_match_role_result_schema', hash: 'must_match_result_digest', binding: 'must_match_stored_passage', path: 'must_be_checkout_relative_file_or_directory' };
    expect(() => f.persistence.acceptResult({ binding, result: value, sha256: target === 'hash' ? '0'.repeat(64) : digest(value) }))
      .toThrow(expect.objectContaining({ code: 'RESULT_INVALID', issues: [expect.objectContaining({ rule: rules[target] })] }));
    expect(f.persistence.getResult(f.handle)).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS n FROM passage_results').get()).toEqual({ n: 0 });
    expect(f.accept().receiptId).toMatch(/^[a-f0-9-]{36}$/);
  });
  it.each(['passage_results', 'criterion_results', 'passage_events', 'events'] as const)('rolls back hash, receipt, summary, criterion rows, phase and events on %s failure', async table => {
    const f = await fixture(); const before = f.storage.getAttempt(f.status.id);
    f.db.exec(`CREATE TRIGGER fail_result BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'private-error'); END`);
    expect(() => f.accept()).toThrow('STORAGE_FAILED'); expect(f.persistence.getResult(f.handle)).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS n FROM criterion_results').get()).toEqual({ n: 0 });
    expect(f.storage.getAttempt(f.status.id)).toEqual(before);
    f.db.exec('DROP TRIGGER fail_result'); expect(f.accept().receiptId).toBeDefined();
  });
  it('refuses SQL busy without acknowledging and later accepts the same payload', async () => {
    const f = await fixture(); f.db.exec('BEGIN IMMEDIATE');
    try { expect(() => f.accept()).toThrow('STORAGE_FAILED'); expect(f.persistence.getResult(f.handle)).toBeNull(); }
    finally { f.db.exec('ROLLBACK'); }
    expect(f.accept().receiptId).toBeDefined();
  });
  it('does not accept results before a handshake or after coordination was revoked', async () => {
    const f = await fixture(); f.persistence.record(f.handle, 'interrupted', 'TRACKING_LOST', 'tracking-lost');
    expect(() => f.accept()).toThrow('TRACKING_LOST'); expect(f.persistence.getResult(f.handle)).toBeNull();
  });
  it('preserves phase and question identity, blocks results until the same-session answer receipt', async () => {
    const f = await fixture(); const question = { formatVersion: 1 as const, decision: 'Choose scope', context: 'A decision is required', alternatives: ['A', 'B'] };
    const input = { binding: f.binding, question, sha256: digest(question) };
    const q = f.persistence.raiseQuestion(input); expect(f.persistence.raiseQuestion(input)).toEqual(q);
    expect(f.storage.getAttempt(f.status.id)).toMatchObject({ phase: 'implementing', suspension: 'HUMAN_DECISION' });
    expect(() => f.accept()).toThrow(); expect(f.persistence.getResult(f.handle)).toBeNull();
    const answerId = randomUUID(); f.persistence.recordAnswer(f.handle, q.questionId, 'A', answerId);
    f.persistence.confirmAnswer(f.handle, answerId, 'delivery_unknown'); expect(() => f.accept()).toThrow();
    f.persistence.confirmAnswer(f.handle, answerId, 'delivered'); expect(f.accept().receiptId).toBeDefined();
  });
  it('enforces immutable captures/results and same-attempt criterion, round and resource constraints', async () => {
    const f = await fixture(); f.accept();
    for (const sql of [
      "UPDATE attempts SET capture_json='{}'", 'DELETE FROM attempts', "UPDATE attempt_criteria SET text='Changed'", 'DELETE FROM attempt_criteria',
      'UPDATE rounds SET round_number=2', 'DELETE FROM rounds', "UPDATE passages SET role='reviewer'", "UPDATE resources SET reference='elsewhere'",
      "UPDATE passage_results SET receipt_id='changed'", 'DELETE FROM passage_results', "UPDATE criterion_results SET verdict='failed'", 'DELETE FROM criterion_results',
    ]) expect(() => f.db.exec(sql)).toThrow();
    expect(() => f.db.prepare('INSERT INTO criterion_results VALUES (?,?,?,?,?)').run(f.handle.passageId, randomUUID(), 'ac-1', 'passed', '["evidence"]')).toThrow();
    expect(() => f.db.prepare('UPDATE resources SET passage_id=? WHERE attempt_id=?').run(randomUUID(), f.status.id)).toThrow();
    expect(() => f.db.prepare("UPDATE attempts SET phase='reviewing',revision=revision+1 WHERE id=?").run(f.status.id)).not.toThrow();
    expect(f.persistence.getResult(f.handle)?.result).toEqual(f.result);
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });
  it('extends validation to a bound reviewer without allowing approval with blocking findings', async () => {
    const f = await fixture(); f.accept();
    const claim = f.storage.beginCapture(f.binding.deliveryVersion)!;
    f.storage.finishCapture(claim, { gitRef: `refs/factory/deliveries/${f.binding.deliveryVersion}`, contentIdentity: 'b'.repeat(40), commitSha: 'c'.repeat(40), hasDelta: true, warnings: [] }, null);
    const reviewer = f.roles.find(r => r.role === 'reviewer')!;
    const review = f.storage.beginReview(f.binding.deliveryVersion)!; const id = review.passageId;
    f.storage.recordReviewWorkspace(f.binding.deliveryVersion, true, null);
    const binding = { ...f.binding, passageId: id, role: 'reviewer' as const }; const handle = { passageId: id };
    f.persistence.reserve({ handle, binding, requestHash: 'a'.repeat(64), state: 'starting', roleResource: reviewer, terminalName: `factory-${id}`, diagnostic: null, effectiveProfile: null, executorVersion: null });
    f.persistence.confirmTerminal(handle, { workspaceId: randomUUID(), terminalId: randomUUID(), ompSessionId: randomUUID() });
    const { id: _id, revision: _revision, created_at_ms: _created, updated_at_ms: _updated, ...profile } = f.reviewerProfile;
    f.persistence.confirmReady(handle, profile, '18.11.1');
    f.storage.recordReviewIntegrity(binding, true);
    const result = { formatVersion: 1 as const, summary: 'Review complete', verdict: 'approved' as const, criteria: f.result.criteria,
      standardsAssessment: { checkedRules: ['AGENTS.md: símbolos em inglês'], findings: [] },
      tddProofReview: { verdict: 'verified' as const, notes: 'Provas conferidas.' },
      findings: [{ key: 'finding-1', criterionIds: ['ac-1'], category: 'correctness', problem: 'Wrong behavior', evidence: ['Observed'], expectedResult: 'Correct behavior', priority: 'high', blocking: true }], resolutions: [] };
    expect(() => f.accept(result, binding)).toThrow('RESULT_INVALID');
    const { standardsAssessment: _noStandards, ...withoutStandards } = { ...result, findings: [] };
    const { tddProofReview: _noTddReview, ...withoutTddReview } = { ...result, findings: [] };
    expect(() => f.accept(withoutStandards, binding)).toThrow('RESULT_INVALID');
    expect(() => f.accept(withoutTddReview, binding)).toThrow('RESULT_INVALID');
    expect(() => f.accept({ ...result, findings: [], tddProofReview: { verdict: 'insufficient', notes: 'Sem falha.' } }, binding)).toThrow('RESULT_INVALID');
    expect(f.persistence.getResult(handle)).toBeNull();
    const accepted = f.accept({ ...result, findings: [] }, binding); expect(f.persistence.getResult(handle)).toEqual(accepted);
  });
  it('AC-3 storage boundary: refuses reviewer not_applicable tddProofReview when producer delivery declared code changes and accepts docs-only', async () => {
    const setupReview = async (declaredFiles: string[]) => {
      const f = await fixture();
      const producerResult: ImplementerResult = declaredFiles.includes('src/feature.ts')
        ? { ...f.result, tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })), declaredFiles }
        : { ...f.result, tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'non_code', justification: 'Apenas documentação.' })), declaredFiles };
      f.accept(producerResult);
      const claim = f.storage.beginCapture(f.binding.deliveryVersion)!;
      f.storage.finishCapture(claim, { gitRef: `refs/factory/deliveries/${f.binding.deliveryVersion}`, contentIdentity: 'b'.repeat(40), commitSha: 'c'.repeat(40), hasDelta: true, warnings: [] }, null);
      const reviewer = f.roles.find(r => r.role === 'reviewer')!;
      const review = f.storage.beginReview(f.binding.deliveryVersion)!;
      const binding = { ...f.binding, passageId: review.passageId, role: 'reviewer' as const };
      const handle = { passageId: review.passageId };
      f.storage.recordReviewWorkspace(f.binding.deliveryVersion, true, null);
      f.persistence.reserve({ handle, binding, requestHash: 'a'.repeat(64), state: 'starting', roleResource: reviewer, terminalName: `factory-${review.passageId}`, diagnostic: null, effectiveProfile: null, executorVersion: null });
      f.persistence.confirmTerminal(handle, { workspaceId: randomUUID(), terminalId: randomUUID(), ompSessionId: randomUUID() });
      const { id: _id, revision: _revision, created_at_ms: _created, updated_at_ms: _updated, ...profile } = f.reviewerProfile;
      f.persistence.confirmReady(handle, profile, '18.11.1');
      f.storage.recordReviewIntegrity(binding, true);
      const reviewResult = { formatVersion: 1 as const, summary: 'Review complete', verdict: 'approved' as const, criteria: f.result.criteria,
        standardsAssessment: { checkedRules: ['AGENTS.md: símbolos em inglês'], findings: [] },
        tddProofReview: { verdict: 'not_applicable' as const, notes: 'Mudança sem código.' },
        findings: [], resolutions: [] };
      return { f, binding, handle, reviewResult };
    };
    const codeCase = await setupReview(['src/feature.ts']);
    expect(() => codeCase.f.accept(codeCase.reviewResult, codeCase.binding)).toThrow(expect.objectContaining({
      code: 'RESULT_INVALID',
      issues: [expect.objectContaining({ path: '/tddProofReview/verdict', rule: 'tdd_proof_review_not_applicable_forbidden_for_code_changes' })],
    }));
    expect(codeCase.f.persistence.getResult(codeCase.handle)).toBeNull();

    const docsCase = await setupReview(['README.md']);
    expect(docsCase.f.accept(docsCase.reviewResult, docsCase.binding)).toMatchObject({ receiptId: expect.any(String) });
  });
  it('AC-4/AC-6 storage boundary: refuses implementer result without tddProofs at SQL persistence', async () => {
    const f = await fixture();
    const { tddProofs: _omitted, ...missing } = f.result;
    expect(() => f.accept(missing)).toThrow(expect.objectContaining({ code: 'RESULT_INVALID',
      issues: [expect.objectContaining({ path: '/tddProofs' })] }));
    expect(() => f.accept({ ...f.result, tddProofs: [f.result.tddProofs![0]!] })).toThrow(expect.objectContaining({ code: 'RESULT_INVALID',
      issues: [expect.objectContaining({ path: '/tddProofs', rule: 'passed_criteria_require_tdd_proof' })] }));
    expect(f.persistence.getResult(f.handle)).toBeNull();
  });
  it('persists delivered skillResource sha256 immutably with the passage', async () => {
    const f = await attemptFixture(); fixtures.push(f); const c = await f.prepare();
    const op = await f.pipeline.startAttempt(c.body, c.context); await f.pipeline.drain();
    const handle = { passageId: f.storage.getAttempt(op.resource.id).passageId };
    const passage = f.persistence.getPassage(handle);
    expect(passage.skillResource).toMatchObject({
      name: 'tdd',
      plugin: 'mattpocock-skills',
      path: expect.stringMatching(/tdd\/SKILL\.md$/),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(() => f.db.prepare('UPDATE passages SET skill_resource_json=? WHERE id=?').run('{}', handle.passageId)).toThrow('IMMUTABLE_RECORD');
  });
  it('rejects cross-links between two existing attempts through composite foreign keys', async () => {
    const f = await fixture(); f.issue.id = 'I_second'; f.issue.number = 18;
    const c = await f.prepare(); const second = await f.pipeline.startAttempt(c.body, c.context); await f.pipeline.drain();
    const a = second.resource.id;
    expect(() => f.db.prepare('INSERT INTO passage_results VALUES (?,?,?,?,?,?)').run(f.handle.passageId, a, 'a'.repeat(64), randomUUID(), '{}', Date.now())).toThrow(/FOREIGN KEY/);
    expect(() => f.db.prepare(`INSERT INTO resources(id,attempt_id,passage_id,kind,reference,owned,launch_state,created_at_ms)
      VALUES (?,?,?,'terminal','cross-linked',0,'planned',?)`).run(randomUUID(), a, f.handle.passageId, Date.now())).toThrow(/FOREIGN KEY/);
    const secondBinding = f.persistence.getPassage({ passageId: f.storage.getAttempt(a).passageId }).binding;
    expect(() => f.db.prepare(`INSERT INTO passages(id,attempt_id,round_number,delivery_version,role,role_resource_json,terminal_name,state,tracking_state,created_at_ms)
      VALUES (?,?,1,?,'reviewer',?,'cross-linked','starting','pending',?)`).run(randomUUID(), f.status.id, secondBinding.deliveryVersion, JSON.stringify(f.roles[1]), Date.now()))
      .toThrow(/PASSAGE_SESSION_BINDING_INVALID/);
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('private adapter with real SQL persistence', () => {
  it('sends ACK only after SQL commits, keeps invalid/failed payload corrigible, and returns the same receipt on repeat', async () => {
    const f = await attemptFixture(); fixtures.push(f);
    f.tools.find(tool => tool.tool === 'omp')!.version = 'omp/18.11.1';
    const workspaceId = randomUUID(); const anchorId = randomUUID(); let callbacks!: ChannelCallbacks;
    const frames: unknown[] = []; const recruit = vi.fn(async () => {});
    const adapter = createMaestriOmp({ dataDirectory: f.directory, persistence: f.persistence,
      host: { maestriExecutable: '/tools/maestri', ompExecutable: '/tools/omp',
        inheritedEnvironment: { MAESTRI_HOST: 'fixture-only', MAESTRI_TOKEN: 'fixture-only', MAESTRI_WORKSPACE_ID: workspaceId, MAESTRI_TERMINAL_ID: anchorId } } }, loadRoleResources(), {
      native: { getCatalog: async () => ({ state: 'unavailable', observed_at_ms: 1, diagnostics: [{ code: 'OMP_CATALOG_UNAVAILABLE', message: 'Controlled catalog unavailable.', recovery: 'No catalog call in this fixture.' }] }),
        validate: async () => ({ anchor: { workspaceId, terminalId: anchorId }, ompVersion: '18.11.1' }), recruit, stop: async () => 'uncertain' },
      bootstrap: async () => ({ path: 'fixture-only', removeSecret: async () => {} }),
      channel: async cb => {
        callbacks = cb;
        return { port: 1, token: 'x'.repeat(43), close: async () => {}, send: async frame => {
          if (typeof frame === 'object' && frame && 'type' in frame && frame.type === 'task-authorized') {
            expect(f.db.prepare('SELECT state,executor_version FROM passages WHERE role=?').get('implementer'))
              .toEqual({ state: 'ready', executor_version: '18.11.1' });
            expect(f.db.prepare('SELECT count(*) AS n FROM passage_measurements').get()).toEqual({ n: 1 });
          }
          if (typeof frame === 'object' && frame && 'receiptId' in frame) {
            expect(f.db.prepare('SELECT receipt_id FROM passage_results WHERE receipt_id=?').get(frame.receiptId)).toEqual({ receipt_id: frame.receiptId });
            expect(f.db.prepare('SELECT count(*) AS n FROM criterion_results').get()).toEqual({ n: 2 });
          }
          frames.push(frame);
        } };
      },
    });
    vi.mocked(f.execution.startPassage).mockImplementation((request, signal) => adapter.startPassage(request, signal));
    try {
      const c = await f.prepare(); const operation = await f.pipeline.startAttempt(c.body, c.context);
      await vi.waitFor(() => expect(recruit).toHaveBeenCalledTimes(1));
      const status = f.storage.getAttempt(operation.resource.id); const request = vi.mocked(f.execution.startPassage).mock.calls[0]![0];
      expect(f.persistence.getResult({ passageId: status.passageId })).toBeNull();
      await callbacks.hello({ type: 'hello', protocolVersion: 1, token: 'x'.repeat(43), sessionId: randomUUID(), terminalId: randomUUID(), workspaceId,
        cwd: request.cwd, provider: 'provider', model: 'model', effort: 'high', tui: true, roleDigest: request.roleResource.sha256, ompVersion: '18.11.1' });
      await callbacks.frame({ type: 'task-submitted' }); await f.pipeline.drain();
      const result = { formatVersion: 1, summary: 'Resultado oficial 😀', writesStopped: true,
        additionalChangesJustification: null,
        criteria: request.criterionIds.map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed'] })), checks: [],
        tddProofs: request.criterionIds.map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })) };
      const call = async (payload: unknown) => { await callbacks.frame({ type: 'call', id: randomUUID(), tool: 'execution_complete', payload }); return frames.at(-1); };
      expect(await call({ summary: 'Turn ended' })).toMatchObject({ ok: false, code: 'RESULT_INVALID' });
      expect(await call({ ...result, declaredFiles: ['../outside'] })).toMatchObject({ ok: false, code: 'RESULT_INVALID',
        validationIssues: [expect.objectContaining({ path: '/declaredFiles/0' })] });
      expect(f.persistence.getResult({ passageId: status.passageId })).toBeNull();
      const question = { formatVersion: 1 as const, decision: 'Choose scope', context: 'Decision required', alternatives: ['A', 'B'] };
      const pending = f.persistence.raiseQuestion({ binding: request.binding, question, sha256: digest(question) });
      expect(await call(result)).toMatchObject({ ok: false, code: 'RESULT_INVALID',
        validationIssues: [{ path: '/questions', rule: 'all_answers_must_be_delivered' }] });
      expect(f.persistence.getResult({ passageId: status.passageId })).toBeNull();
      const answerId = randomUUID();
      f.persistence.recordAnswer({ passageId: status.passageId }, pending.questionId, 'A', answerId);
      f.persistence.confirmAnswer({ passageId: status.passageId }, answerId, 'delivery_unknown');
      f.persistence.confirmAnswer({ passageId: status.passageId }, answerId, 'delivered');
      f.db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fixture'); END");
      expect(await call(result)).toMatchObject({ ok: false, code: 'STORAGE_FAILED' });
      expect(f.persistence.getResult({ passageId: status.passageId })).toBeNull(); f.db.exec('DROP TRIGGER fail_result');
      const ack = await call(result); expect(ack).toMatchObject({ ok: true, receiptId: expect.any(String) });
      expect(await call(result)).toMatchObject({ ok: true, receiptId: (ack as { receiptId: string }).receiptId });
      expect(f.db.prepare('SELECT count(*) AS n FROM passage_results').get()).toEqual({ n: 1 });
    } finally { await adapter.close(); }
  });
  it('AC-2: refuses non_code tddProof when controller observes code changes in the attempt workspace and accepts docs-only changes', async () => {
    const base = attemptBase();
    Object.assign(base.github, { getCommitIdentity: async () => complete({ id: 'ACCOUNT_test', databaseId: 42, login: 'test-user' }) });
    let callbacks!: ChannelCallbacks;
    const frames: unknown[] = [];
    const workspaceId = randomUUID();
    const anchorId = randomUUID();
    const recruit = vi.fn(async (_name: string, recruitCwd: string) => { cwd = recruitCwd; });
    const f = await composeAttemptFixture(base, {
      ports: {
        host: {
          execution: {
            maestriExecutable: '/tools/maestri', ompExecutable: '/tools/omp',
            inheritedEnvironment: { MAESTRI_HOST: 'fixture', MAESTRI_TOKEN: 'fixture', MAESTRI_WORKSPACE_ID: workspaceId, MAESTRI_TERMINAL_ID: anchorId },
          },
        },
        executionFactory: options => createMaestriOmp(options, loadRoleResources(), {
          native: {
            getCatalog: async () => ({ state: 'unavailable', observed_at_ms: 1, diagnostics: [{ code: 'OMP_CATALOG_UNAVAILABLE', message: 'Unavailable', recovery: 'None' }] }),
            validate: async () => ({ anchor: { workspaceId, terminalId: anchorId }, ompVersion: '18.11.1' }),
            recruit,
            stop: async () => 'confirmed',
          },
          bootstrap: async () => ({ path: 'fixture', removeSecret: async () => {} }),
          channel: async cb => { callbacks = cb; return { port: 1, token: 'x'.repeat(43), close: async () => {}, send: async frame => {
            frames.push(frame);
            if (typeof frame === 'object' && frame && 'type' in frame && frame.type === 'continuation-check' && 'passageId' in frame) {
              queueMicrotask(() => { void cb.frame({ type: 'continuation-idle', passageId: frame.passageId }); });
            }
          } }; },
        }),
      },
    });
    fixtures.push(f);
    let cwd = '';
    let observedFiles: string[] = ['README.md', 'index.html'];
    Object.assign(f.workspaces, { observeAttemptChangedFiles: vi.fn(async () => observedFiles) });
    const c = await f.prepare();
    const op = await f.pipeline.startAttempt(c.body, c.context);
    await vi.waitFor(() => expect(recruit).toHaveBeenCalledTimes(1));
    const status = f.storage.getAttempt(op.resource.id);
    const passage = f.persistence.getPassage({ passageId: status.passageId });
    await callbacks.hello({
      type: 'hello', protocolVersion: 1, token: 'x'.repeat(43), sessionId: randomUUID(), terminalId: randomUUID(), workspaceId,
      cwd, provider: 'provider', model: 'model', effort: 'high', tui: true, roleDigest: passage.roleResource.sha256, ompVersion: '18.11.1',
    });
    await callbacks.frame({ type: 'task-submitted' });
    await f.pipeline.drain();

    const call = async (payload: unknown) => { await callbacks.frame({ type: 'call', id: randomUUID(), tool: 'execution_complete', payload }); return frames.at(-1); };
    const docOnlyPayload = {
      formatVersion: 1, summary: 'Docs', writesStopped: true, additionalChangesJustification: null,
      criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Docs updated'] })),
      checks: [],
      tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'non_code', justification: 'Apenas documentação.' })),
    };

    // Controller observes code file `index.html` even though agent only declares `README.md` -> refused!
    const refused = await call({ ...docOnlyPayload, declaredFiles: ['README.md'] });
    expect(refused).toMatchObject({
      ok: false,
      code: 'RESULT_INVALID',
      validationIssues: [expect.objectContaining({ path: '/tddProofs', rule: 'tdd_proof_required_for_code_changes' })],
    });
    expect(f.persistence.getResult({ passageId: status.passageId })).toBeNull();

    // When controller observes only documentation files -> accepted!
    observedFiles = ['README.md', 'docs/diagram.png', 'notes.txt', 'guide.mdx', 'CHANGELOG.rst'];
    const accepted = await call(docOnlyPayload);
    expect(accepted).toMatchObject({ ok: true });
  });
  it('AC-3: refuses reviewer not_applicable tddProofReview when controller delivery diff altered code and accepts docs-only changes', async () => {
    const base = attemptBase();
    Object.assign(base.github, { getCommitIdentity: async () => complete({ id: 'ACCOUNT_test', databaseId: 42, login: 'test-user' }) });
    let callbacks!: ChannelCallbacks;
    const frames: unknown[] = [];
    const workspaceId = randomUUID();
    const anchorId = randomUUID();
    let cwd = '';
    const recruit = vi.fn(async (_name: string, recruitCwd: string) => { cwd = recruitCwd; });
    const f = await composeAttemptFixture(base, {
      ports: {
        host: {
          execution: {
            maestriExecutable: '/tools/maestri', ompExecutable: '/tools/omp',
            inheritedEnvironment: { MAESTRI_HOST: 'fixture', MAESTRI_TOKEN: 'fixture', MAESTRI_WORKSPACE_ID: workspaceId, MAESTRI_TERMINAL_ID: anchorId },
          },
        },
        executionFactory: options => createMaestriOmp(options, loadRoleResources(), {
          native: {
            getCatalog: async () => ({ state: 'unavailable', observed_at_ms: 1, diagnostics: [{ code: 'OMP_CATALOG_UNAVAILABLE', message: 'Unavailable', recovery: 'None' }] }),
            validate: async () => ({ anchor: { workspaceId, terminalId: anchorId }, ompVersion: '18.11.1' }),
            recruit,
            stop: async () => 'confirmed',
          },
          bootstrap: async () => ({ path: 'fixture', removeSecret: async () => {} }),
          channel: async cb => { callbacks = cb; return { port: 1, token: 'x'.repeat(43), close: async () => {}, send: async frame => {
            frames.push(frame);
            if (typeof frame === 'object' && frame && 'type' in frame && frame.type === 'continuation-check' && 'passageId' in frame) {
              queueMicrotask(() => { void cb.frame({ type: 'continuation-idle', passageId: frame.passageId }); });
            }
          } }; },
        }),
      },
    });
    fixtures.push(f);
    let diffPaths = ['README.md', 'src/app.ts'];
    Object.assign(f.workspaces, {
      captureDelivery: vi.fn(async (input: { deliveryId: string }) => ({ gitRef: `refs/factory/deliveries/${input.deliveryId}`,
        contentIdentity: digest(input).slice(0, 40), commitSha: digest({ commit: input }).slice(0, 40), hasDelta: true, warnings: [] })),
      materializeReview: vi.fn(async () => join(f.directory, 'review')),
      validateReview: vi.fn(async () => true),
      getDeliveryDiff: vi.fn(async () => ({
        entries: diffPaths.map(path => ({ path, oldPath: null, status: 'M', oldMode: '100644', newMode: '100644', binary: false, unsupported: null, patch: '+x' })),
        nextCursor: null,
        hasMore: false,
      })),
    });
    const c = await f.prepare();
    const op = await f.pipeline.startAttempt(c.body, c.context);
    await vi.waitFor(() => expect(recruit).toHaveBeenCalledTimes(1));
    const producerStatus = f.storage.getAttempt(op.resource.id);
    const producerPassage = f.persistence.getPassage({ passageId: producerStatus.passageId });
    await callbacks.hello({
      type: 'hello', protocolVersion: 1, token: 'x'.repeat(43), sessionId: randomUUID(), terminalId: randomUUID(), workspaceId,
      cwd, provider: 'provider', model: 'model', effort: 'high', tui: true, roleDigest: producerPassage.roleResource.sha256, ompVersion: '18.11.1',
    });
    await callbacks.frame({ type: 'task-submitted' });
    await callbacks.frame({
      type: 'call',
      id: randomUUID(),
      tool: 'execution_complete',
      payload: {
        formatVersion: 1, summary: 'Done', writesStopped: true, additionalChangesJustification: null,
        declaredFiles: ['README.md'],
        criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed'] })),
        checks: [],
        tddProofs: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, kind: 'tdd', testCommand: 'npx vitest run', redOutput: 'FAIL', greenOutput: 'PASS' })),
      },
    });
    await vi.waitFor(() => expect(recruit).toHaveBeenCalledTimes(2));
    const reviewStatus = f.storage.getAttempt(op.resource.id);
    const review = f.storage.getReview(reviewStatus.deliveryId!)!;
    const reviewerPassage = f.persistence.getPassage({ passageId: review.passageId });
    await callbacks.hello({
      type: 'hello', protocolVersion: 1, token: 'x'.repeat(43), sessionId: randomUUID(), terminalId: randomUUID(), workspaceId,
      cwd, provider: 'provider', model: 'model', effort: 'high', tui: true, roleDigest: reviewerPassage.roleResource.sha256, ompVersion: '18.11.1',
    });
    await callbacks.frame({ type: 'task-submitted' });

    const callReview = async (payload: unknown) => { await callbacks.frame({ type: 'call', id: randomUUID(), tool: 'execution_complete', payload }); return frames.at(-1); };
    const notApplicableReview = {
      formatVersion: 1, summary: 'Reviewed', verdict: 'approved',
      criteria: ['ac-1', 'ac-2'].map(criterionId => ({ criterionId, verdict: 'passed', evidence: ['Observed'] })),
      standardsAssessment: { checkedRules: ['AGENTS.md'], findings: [] },
      tddProofReview: { verdict: 'not_applicable', notes: 'Sem alteração de código.' },
      disputeResponses: [], assessments: [], commandRepetitions: [],
      findings: [], resolutions: [],
    };
    const refused = await callReview(notApplicableReview);
    expect(refused).toMatchObject({
      ok: false,
      code: 'RESULT_INVALID',
      validationIssues: [expect.objectContaining({ path: '/tddProofReview/verdict', rule: 'tdd_proof_review_not_applicable_forbidden_for_code_changes' })],
    });
    expect(f.persistence.getResult({ passageId: review.passageId })).toBeNull();

    diffPaths = ['docs/manual.md'];
    expect(await callReview(notApplicableReview)).toMatchObject({ ok: true });
    await f.pipeline.drain();
  });
});
