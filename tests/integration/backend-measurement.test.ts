import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { GitHubQueryResult, GitHubProjectDetails, IssueContext, ProjectItem } from '#contracts';
import type { IssueQueueContext } from '../../apps/controller/src/modules/github/index.js';
import { GraphQLReader, GitHubRunnerError, collect, queryLimits, type CommandResponse } from '../../apps/controller/src/modules/github/transport.js';
import { attemptBase } from '../fixtures/attempt.js';
import { BackendMeasurement } from '../fixtures/backend-measurement.js';
import { observationWire, type ObservationWireControls } from '../fixtures/observation-wire.js';

/**
 * The GraphQL runner under measurement: counts of physical sends, the 4 MiB response budget and its grouped ceilings, the shared cooldown and the
 * admission queue. The reads are the ones the controller still makes (identity, project items, issue contexts, confirmations), over synthetic wire responses.
 */
interface WireScenario { id: string; issuesPerProject: number; memberships: 1 | 2 | 3; pages: 1 | 2; latencyMs: number; largeCommentBytes: number }
const baseScenario: WireScenario = { id: 'one-page-one-membership', issuesPerProject: 10, memberships: 1, pages: 1, latencyMs: 5, largeCommentBytes: 0 };
const confirmationScenario: WireScenario = { id: 'two-page-two-memberships', issuesPerProject: 10, memberships: 2, pages: 2, latencyMs: 5, largeCommentBytes: 0 };
const groupedResponseScenario: WireScenario = { id: 'large-grouped-response', issuesPerProject: 2, memberships: 3, pages: 2, latencyMs: 5, largeCommentBytes: 0 };

/** One synthetic project whose issues carry `memberships` project items each, served through the unmodified production GraphQL client. */
async function wireFixture(scenario: WireScenario, meter: BackendMeasurement, controls: ObservationWireControls, path: 'client' | 'composed') {
  const base = attemptBase();
  const boardId = 'PVT_synthetic_0';
  const issues = new Map<string, IssueContext>();
  const rows: ProjectItem[] = [];
  for (let number = 1; number <= scenario.issuesPerProject; number++) {
    const id = `I_synthetic_0_${number}`; const itemId = `ITEM_synthetic_0_${number}`;
    const issue = { ...structuredClone(base.issue), id, number, title: `Synthetic ${number}`, url: `${base.issue.repository.url}/issues/${number}`,
      memberships: Array.from({ length: scenario.memberships }, (_, membership) => ({ ...structuredClone(base.issue.memberships[0]!),
        itemId: membership === 0 ? itemId : `${itemId}_${membership}`, projectId: membership === 0 ? boardId : `PVT_extra_${membership}` })) };
    issues.set(id, issue);
    rows.push({ id: itemId, contentId: id, kind: 'issue', archived: false, executable: true, title: issue.title, url: issue.url });
  }
  const projects = new Map<string, GitHubProjectDetails>([[boardId, { ...structuredClone(base.project), project: { ...base.project.project, id: boardId } }]]);
  const remote = observationWire({ issues, items: new Map([[boardId, rows]]), projects, pages: scenario.pages, account: () => 'ACCOUNT_test',
    latencyMs: scenario.latencyMs, largeCommentBytes: scenario.largeCommentBytes }, meter, controls, path);
  const traced = <T>(operation: string, run: () => Promise<GitHubQueryResult<T>>) => meter.measure('logical', operation, run, result => result.state === 'complete' ? 'success' : 'failure');
  function getIssueContextById(id: string): Promise<GitHubQueryResult<IssueContext | ProjectItem>>;
  function getIssueContextById(id: string, options: { purpose: 'queue' }): Promise<GitHubQueryResult<IssueQueueContext | ProjectItem>>;
  function getIssueContextById(id: string, options?: { purpose: 'queue' }): Promise<GitHubQueryResult<IssueContext | IssueQueueContext | ProjectItem>> {
    return traced<IssueContext | IssueQueueContext | ProjectItem>('issue', () => options ? remote.getIssueContextById(id, options) : remote.getIssueContextById(id));
  }
  return {
    github: { getIdentity: () => traced('identity', () => remote.getIdentity()), listProjectItems: (id: string) => traced('items', () => remote.listProjectItems(id)), getIssueContextById },
    readFullIssueContext: (id: string) => traced('issue.full-context', () => remote.getIssueContextById(id)),
    async close() { base.dispose(); },
  };
}

const wire = (data: unknown, status = 200): CommandResponse => ({ exitCode: 0,
  stdout: `HTTP/2.0 ${status} Response\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ data })}` });
const page = (ids: string[], cursor: string | null) => ({ connection: { nodes: ids.map(id => ({ id })),
  pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } } });
function issueContext(value: IssueContext | IssueQueueContext | ProjectItem | null): value is IssueContext {
  return value !== null && 'comments' in value;
}
function confirmationOracles(issue: IssueContext) {
  const expectedBody = 'C12-MARKER\nExpected confirmation';
  const expectedHash = createHash('sha256').update(expectedBody, 'utf8').digest('hex');
  const commentMatches = issue.comments.filter(comment => comment.body === expectedBody
    && createHash('sha256').update(comment.body, 'utf8').digest('hex') === expectedHash
    && comment.author?.id === 'ACCOUNT_test' && comment.url === `${issue.url}#issuecomment-1`).length === 1;
  const membership = issue.memberships.filter(value => value.itemId === 'ITEM_synthetic_0_1' && value.projectId === 'PVT_synthetic_0' && !value.archived);
  const statusMatches = membership.length === 1 && membership[0]!.statusValues.length === 1
    && membership[0]!.statusValues[0]!.fieldId === 'FIELD_test' && membership[0]!.statusValues[0]!.optionId === 'READY';
  return { commentMatches, statusMatches };
}

describe('backend observation measurement', () => {
  it('counts executions of reused SQLite statements and excludes setup', () => {
    const meter = new BackendMeasurement(); const restore = meter.installSql();
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE sample(id INTEGER UNIQUE)');
      const insert = db.prepare('INSERT INTO sample VALUES (?)');
      const read = db.prepare('SELECT * FROM sample');
      expect(meter.spans).toEqual([]);
      meter.observe('sql', 'display', () => {
        insert.run(1); insert.run(2); read.all(); read.get();
        expect(() => insert.run(1)).toThrow();
        db.exec('DELETE FROM sample');
        expect(() => db.prepare('INSERT INTO missing VALUES (1)').run()).toThrow();
      });
      expect(meter.spans.map(s => s.operation)).toEqual(['run', 'run', 'all', 'get', 'run', 'exec']);
      expect(meter.report().counts.failure).toBe(1);
      expect(JSON.stringify(meter.spans)).not.toContain('sample');
    } finally { db.close(); restore(); }
  });

  it.each([
    { name: 'additional-pages', pages: [wire(page(['a'], 'next')), wire(page(['b'], null))], state: 'complete', sends: 2 },
    { name: 'repeated-id', pages: [wire(page(['a'], 'next')), wire(page(['a'], null))], state: 'partial', sends: 2 },
    { name: 'inconsistent-cursor', pages: [wire(page(['a'], 'same')), wire(page(['b'], 'same'))], state: 'partial', sends: 2 },
    { name: 'denied', pages: [wire({}, 403)], state: 'inaccessible', sends: 1 },
    { name: 'pagination-failure', pages: [wire(page(['a'], 'next')), wire({}, 500)], state: 'partial', sends: 2 },
  ])('counts actual runner invocations for $name', async scenario => {
    const meter = new BackendMeasurement(); const responses = [...scenario.pages];
    const reader = new GraphQLReader(async () => meter.measure('graphql', 'page', async () => {
      const response = responses.shift(); if (!response) throw new Error('UNEXPECTED_SEND'); return response;
    }));
    const result = await meter.observe(scenario.name, 'display', () => meter.measure('logical', 'collect', () =>
      collect(reader.scope(), 'synthetic', {}, data => data.connection, node => node.id, node => String(node.id))));
    expect(result.state).toBe(scenario.state);
    expect(meter.spans.filter(s => s.layer === 'graphql')).toHaveLength(scenario.sends);
  });

  it('does not count sends blocked by context, shared throttle or operation budget', async () => {
    const meter = new BackendMeasurement();
    await meter.observe('limits', 'authorization', async () => {
      const unavailable = new GraphQLReader(undefined);
      expect((await unavailable.query('synthetic', {})).state).toBe('context_unavailable');
      const throttled = new GraphQLReader(async () => meter.measure('graphql', 'page', async () => wire({}, 429)), () => 1000);
      await throttled.scope().query('synthetic', {}); await throttled.scope().query('synthetic', {});
      const budget = new GraphQLReader(async () => meter.measure('graphql', 'page', async () => wire({ ok: true }))).scope();
      for (let i = 0; i < queryLimits.operationQueries; i++) await budget.query('synthetic', {});
      expect((await budget.query('synthetic', {})).diagnostics.map(d => d.code)).toContain('QUERY_LIMIT');
    });
    expect(meter.spans.filter(s => s.layer === 'graphql')).toHaveLength(1 + queryLimits.operationQueries);
  });

  it('starts the physical counter only when the runner confirms send, including late completion', async () => {
    const meter = new BackendMeasurement();
    await meter.observe('native-seam', 'authorization', async () => {
      const blocked = new GraphQLReader(meter.runner(async () => { throw new GitHubRunnerError('CONTEXT_UNAVAILABLE'); }));
      expect((await blocked.query('synthetic', {})).state).toBe('context_unavailable');
      expect(meter.spans).toHaveLength(0);
      const sent = new GraphQLReader(meter.runner(async (_input, onSend) => {
        onSend?.(); meter.abort('native-seam'); await Promise.resolve(); return wire({ ok: true });
      }));
      expect((await sent.query('synthetic', {})).state).toBe('complete');
      expect(meter.spans).toHaveLength(1);
      expect(meter.report().drainedAfterAbort).toBe(1);
    });
  });

  it('keeps sent work physically unknown after logical failure until the child close arrives', async () => {
    const meter = new BackendMeasurement();
    let physicallyClosed = false;
    let resolveClose!: () => void;
    const completion = new Promise<void>(resolve => { resolveClose = resolve; });
    const lifecycle = { sent: true, killRequested: true, killFailed: false, get physicallyClosed() { return physicallyClosed; }, completion };
    const runner = meter.runner(async (_input, onSend) => {
      onSend?.(); throw new GitHubRunnerError('CLI_UNAVAILABLE', lifecycle);
    });
    const reader = new GraphQLReader(runner);
    const scopedReader = reader.scope();
    const result = await meter.observe('late-child-close', 'authorization', () => scopedReader.query('synthetic', {}));
    expect(result).toMatchObject({ state: 'unavailable', diagnostics: [{ code: 'CLI_UNAVAILABLE' }] });
    expect(reader.pendingPhysicalSends).toBe(1);
    expect(scopedReader.pendingPhysicalSends).toBe(1);
    const input = { scenario: 'late-child-close', purpose: 'authorization', repetition: 1, result: 'unavailable', equivalent: null };
    expect(meter.record('late-child-close', input).physical_completion).toBe('unknown');
    physicallyClosed = true; resolveClose(); await completion; await Promise.resolve();
    expect(reader.pendingPhysicalSends).toBe(0);
    expect(meter.record('late-child-close', input).physical_completion).toBe('observed');
  });

  it('separates overlapping dependency work, HTTP duration, pending and drain after web abort', async () => {
    let now = 0; const meter = new BackendMeasurement(() => now);
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const work = (id: string) => meter.observe(id, 'display', () => meter.measure('http', 'GET /api/v1/board', () =>
      meter.measure('graphql', 'page', () => gate)));
    const first = work('first'); const second = work('second');
    expect(meter.report().peak).toBe(2);
    expect(meter.report().counts.pending).toBe(4);
    meter.abort('first'); now = 10; release!(); await Promise.all([first, second]);
    expect(meter.report()).toMatchObject({ dependencyWorkMs: 20, dependencyWindowMs: 10, httpMs: [10, 10], drainedAfterAbort: 1 });
    expect(meter.report('first').drainedAfterAbort).toBe(1);
    expect(meter.report('second').drainedAfterAbort).toBe(0);
    await meter.observe('outcomes', 'scope', async () => {
      for (const name of ['TimeoutError', 'AbortError', 'Error']) {
        await expect(meter.measure('logical', 'read', async () => { const error = new Error('synthetic'); error.name = name; throw error; })).rejects.toThrow();
      }
    });
    expect(meter.report('outcomes').counts).toMatchObject({ timeout: 1, cancelled: 1, failure: 1 });
  });


  it.each(['client', 'composed'] as const)('accepts grouped responses above 4 MiB within the 2 and 3 membership ceilings through %s', async path => {
    for (const memberships of [2, 3] as const) {
      const sendOrder: string[] = [];
      const responseLimits: Array<number | null> = [];
      const responseSizes: number[] = [];
      const controls: ObservationWireControls = { sendOrder, responseLimit: value => responseLimits.push(value),
        afterResponse: bytes => responseSizes.push(bytes), applyLatency: true, groupedResponseExtraBytes: 4_500_000, unicodeEnvelope: true };
      const meter = new BackendMeasurement();
      const scenario = { ...groupedResponseScenario, id: `large-group-${memberships}`, memberships };
      const fixture = await wireFixture(scenario, meter, controls, path);
      try {
        let priorSendOrder: readonly string[] | null = null;
        for (let repetition = 1; repetition <= 3; repetition++) {
          const observation = `large-grouped-response-${path}-${memberships}-${repetition}`;
          controls.repetition = repetition; sendOrder.length = 0; responseLimits.length = 0; responseSizes.length = 0;
          const result = await meter.observe(observation, 'scheduler', () => meter.measure('http', 'scenario', () =>
            fixture.github.getIssueContextById('I_synthetic_0_1', { purpose: 'queue' })));
          expect(result.state).toBe('complete');
          expect(result.data?.id).toBe('I_synthetic_0_1');
          expect(result.data && 'memberships' in result.data).toBe(true);
          if (!result.data || !('memberships' in result.data)) throw new Error('SYNTHETIC_GROUPED_CONTEXT_FAILED');
          expect(result.data.memberships).toHaveLength(memberships);
          const ceiling = queryLimits.responseBytes * memberships;
          const groupedBytes = responseSizes.filter(bytes => bytes > queryLimits.responseBytes);
          expect(groupedBytes).toHaveLength(1);
          expect(groupedBytes[0]).toBeLessThan(ceiling);
          expect(responseLimits).toContain(ceiling);
          expect(sendOrder.filter(operation => operation.startsWith('GroupedValues:'))).toHaveLength(1);
          if (priorSendOrder) expect(sendOrder).toEqual(priorSendOrder);
          priorSendOrder = [...sendOrder];
          const record = meter.record(observation, { scenario: `large-grouped-response-${path}-${memberships}`, purpose: 'queue.grouped-values',
            repetition, result: `${result.state};diagnostics=${result.diagnostics.map(item => item.code).join(',')}`, equivalent: true });
          expect(record.response_bytes).toBe(responseSizes.reduce((total, bytes) => total + bytes, 0));
        }
      } finally { await fixture.close(); }
    }
  }, 60_000);

  it.each(['client', 'composed'] as const)('rejects a simple response above its 4 MiB ceiling through %s', async path => {
    const sendOrder: string[] = [];
    const responseLimits: Array<number | null> = [];
    const responseSizes: number[] = [];
    const controls: ObservationWireControls = { sendOrder, responseLimit: value => responseLimits.push(value),
      afterResponse: bytes => responseSizes.push(bytes), simpleResponseExtraBytes: queryLimits.responseBytes, unicodeEnvelope: true };
    const meter = new BackendMeasurement();
    const fixture = await wireFixture({ ...groupedResponseScenario, id: 'simple-over-limit', memberships: 1 }, meter, controls, path);
    try {
      const result = await fixture.github.getIssueContextById('I_synthetic_0_1', { purpose: 'queue' });
      expect(result.state).toBe('partial');
      expect(result.diagnostics.map(item => item.code)).toContain('QUERY_FAILED');
      expect(responseLimits).toContain(queryLimits.responseBytes);
      expect(responseSizes.filter(bytes => bytes > queryLimits.responseBytes)).toHaveLength(1);
      expect(sendOrder.filter(operation => operation.startsWith('ItemValues:'))).toHaveLength(1);
    } finally { await fixture.close(); }
  }, 60_000);

  it.each([
    { memberships: 2 as const, ceiling: queryLimits.responseBytes * 2 },
    { memberships: 3 as const, ceiling: queryLimits.responseBytes * 3 },
  ])('rejects a grouped response above the $memberships membership ceiling', async ({ memberships, ceiling }) => {
    const sendOrder: string[] = [];
    const responseLimits: Array<number | null> = [];
    const responseSizes: number[] = [];
    const controls: ObservationWireControls = { sendOrder, responseLimit: value => responseLimits.push(value),
      afterResponse: bytes => responseSizes.push(bytes), groupedResponseExtraBytes: ceiling, unicodeEnvelope: true };
    const meter = new BackendMeasurement();
    const scenario = { ...groupedResponseScenario, id: `excess-group-${memberships}`, memberships };
    const fixture = await wireFixture(scenario, meter, controls, 'composed');
    try {
      const result = await fixture.github.getIssueContextById('I_synthetic_0_1', { purpose: 'queue' });
      expect(result.state).toBe('partial');
      expect(responseLimits).toContain(ceiling);
      expect(responseSizes.some(bytes => bytes > ceiling)).toBe(true);
      expect(sendOrder.filter(operation => operation.startsWith('GroupedValues:'))).toHaveLength(1);
    } finally { await fixture.close(); }
  }, 60_000);


  it.each(['client', 'composed'] as const)('records exact, divergent and paginated confirmation reads through %s', async path => {
    const cases = [
      { label: 'exact', commentConfirmation: 'exact' as const, statusConfirmation: 'exact' as const, commentBytes: 0, comments: true, status: true },
      { label: 'absent', commentConfirmation: 'absent' as const, statusConfirmation: 'exact' as const, commentBytes: 0, comments: false, status: true },
      { label: 'duplicate', commentConfirmation: 'duplicate' as const, statusConfirmation: 'exact' as const, commentBytes: 0, comments: false, status: true },
      { label: 'divergent', commentConfirmation: 'divergent' as const, statusConfirmation: 'divergent' as const, commentBytes: 0, comments: false, status: false },
      { label: 'second-page', commentConfirmation: 'second_page' as const, statusConfirmation: 'second_page' as const, commentBytes: 64, comments: true, status: true },
    ];
    for (const testCase of cases) {
      let priorSendOrder: readonly string[] | null = null;
      for (let repetition = 1; repetition <= 3; repetition++) {
        const meter = new BackendMeasurement(); const scenario = confirmationScenario;
        const sendOrder: string[] = [];
        const controls: ObservationWireControls = { sendOrder, commentConfirmation: testCase.commentConfirmation,
          statusConfirmation: testCase.statusConfirmation, commentBytes: testCase.commentBytes, applyLatency: true };
        const fixture = await wireFixture(scenario, meter, controls, path);
        try {
          const observation = `confirmation-${testCase.label}-${path}-${repetition}`;
          const result = await meter.observe(observation, 'publication.confirmation', () => meter.measure('http', 'scenario', () =>
            fixture.readFullIssueContext('I_synthetic_0_1')));
          if (!issueContext(result.data)) throw new Error(`SYNTHETIC_CONFIRMATION_CONTEXT_FAILED:${result.state}:${result.diagnostics.map(item => item.code).join(',')}:${controls.sendOrder?.join(',') ?? ''}`);
          const oracle = confirmationOracles(result.data);
          expect(oracle).toEqual({ commentMatches: testCase.comments, statusMatches: testCase.status });
          if (priorSendOrder) expect(sendOrder).toEqual(priorSendOrder);
          priorSendOrder = [...sendOrder];
          const record = meter.record(observation, { scenario: `confirmation-${testCase.label}-${path}`, purpose: 'comment+status-confirmation',
            repetition, result: `${result.state};comment=${oracle.commentMatches ? 'confirmed' : 'not-confirmed'};status=${oracle.statusMatches ? 'confirmed' : 'divergent'}`,
            equivalent: result.state === 'complete' && oracle.commentMatches === testCase.comments && oracle.statusMatches === testCase.status });
          expect(record).toMatchObject({ equivalent: true, physical_sends: expect.any(Number) });
        } finally { await fixture.close(); }
      }
    }
  });


  it('records cooldown and physical saturation separately from logical concurrency', async () => {
    const scenario = baseScenario; const meter = new BackendMeasurement();
    const fixture = await wireFixture(scenario, meter, { fault: 'throttle', applyLatency: true }, 'client');
    try {
      const observation = 'cooldown-one-instance';
      const results = await meter.observe(observation, 'scheduler', () => meter.measure('http', 'scenario', async () => {
        const first = await fixture.github.listProjectItems('PVT_synthetic_0');
        const second = await fixture.github.listProjectItems('PVT_synthetic_0');
        if (second.state === 'rate_limited') meter.noteCooldownBlock();
        return [first.state, second.state];
      }));
      expect(results).toEqual(['rate_limited', 'rate_limited']);
      expect(meter.report(observation).peak).toBe(1);
      const record = meter.record(observation, { scenario: 'shared-cooldown-client', purpose: 'identity', repetition: 1,
        result: results.join(','), equivalent: true });
      expect(record).toMatchObject({ logical_calls: 2, physical_sends: 1, cooldown_blocks: 1, response_bytes: expect.any(Number) });
      expect(record.provider_simulated_ms).toBe(5);
    } finally { await fixture.close(); }

    const saturatedMeter = new BackendMeasurement();
    const saturated = await wireFixture(scenario, saturatedMeter, { applyLatency: true }, 'composed');
    try {
      const observation = 'six-send-saturation';
      const results = await saturatedMeter.observe(observation, 'scheduler', () => saturatedMeter.measure('http', 'scenario', () =>
        Promise.all(Array.from({ length: 6 }, () => saturated.github.getIdentity()))));
      expect(results.every(result => result.state === 'complete')).toBe(true);
      const record = saturatedMeter.record(observation, { scenario: 'six-send-saturation-composed', purpose: 'scheduler', repetition: 1,
        result: 'six-complete', equivalent: true });
      expect(record).toMatchObject({ logical_calls: 6, physical_sends: 6, peak_in_flight: 3, cooldown_blocks: 0 });
      expect(record.peak_logical_in_flight).toBe(6);
      expect(record.admission_wait_ms).toBeGreaterThan(0);
      expect(record.provider_simulated_ms).toBe(30);
    } finally { await saturated.close(); }

    const failedMeter = new BackendMeasurement();
    const failedFixture = await wireFixture(scenario, failedMeter, { fault: 'runner_failure', applyLatency: true }, 'client');
    try {
      const observation = 'sent-runner-failure';
      const result = await failedMeter.observe(observation, 'scheduler', () => failedMeter.measure('http', 'scenario', () =>
        failedFixture.github.listProjectItems('PVT_synthetic_0')));
      expect(result.state).toBe('unavailable');
      const record = failedMeter.record(observation, { scenario: 'runner-failure-after-send-client', purpose: 'scheduler', repetition: 1,
        result: result.state, equivalent: false });
      expect(record).toMatchObject({ physical_sends: 1, response_bytes: null, physical_completion: 'unknown' });
      expect(record.conservative_unknown_consumption_bytes).toBe(queryLimits.responseBytes);
    } finally { await failedFixture.close(); }
  });
});
