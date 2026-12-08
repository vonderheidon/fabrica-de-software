import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueueSummaryChanged } from '../../apps/controller/src/modules/projects/index.js';
import { attemptFixture, complete, type AttemptFixture } from '../fixtures/attempt.js';

// SPEC §8: T-Q2 and T-Q3. The composition owns ONE Queue, so the backoff of the scheduler reaches the display read (D2 item 1),
// while a completed display read never becomes dispatch authority (I-2).

const fixtures: AttemptFixture[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) await f.close();
});

/** The production composition (no `queue` override) over the doubles of the attempt fixture. The 1 s tick of the pipeline is not faked in, so every read is explicit. */
async function composed(options: { automation: boolean }) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await attemptFixture();
  fixtures.push(f);
  if (options.automation) {
    const settings = f.storage.getGlobalConfiguration();
    f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: settings.etag, body: { changes: { automation_enabled: true } }, changes: { automation_enabled: true } });
  }
  vi.mocked(f.github.listProjectItems).mockResolvedValue(complete([{ id: 'ITEM_test', archived: false, kind: 'issue', contentId: f.issue.id, title: f.issue.title, url: f.issue.url, executable: true }]));
  const { projects, queue, pipeline } = f.composition.modules;
  return { f, projects, queue, pipeline };
}

const unavailable = { state: 'unavailable' as const, data: null, diagnostics: [], retryAtMs: null };

describe('one Queue shared by the pipeline and the display read (T-Q2)', () => {
  it('a read failure seen by the pipeline defers the display read without a new identity read, and the clock releases both ends', async () => {
    const { f, projects, queue, pipeline } = await composed({ automation: true });
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
    const identity = vi.mocked(f.github.getIdentity);
    // The first read is the account check of the pipeline; the next one, inside the queue observation, is the injected failure.
    identity.mockResolvedValueOnce(complete({ id: 'ACCOUNT_test', login: 'test-user' })).mockResolvedValue(unavailable);

    // The pipeline observes the queue and the injected read failure defines the backoff.
    await pipeline.tick();
    const readsAfterFailure = identity.mock.calls.length;
    expect(readsAfterFailure).toBeGreaterThan(0);

    // The display read of the panel goes through the same instance: deferred, no GitHub read, with the diagnostic.
    const deferred = await projects.getQueue({});
    expect(identity).toHaveBeenCalledTimes(readsAfterFailure);
    expect(deferred.observation.diagnostics.map(entry => entry.code)).toContain('QUEUE_READ_BACKOFF');
    const retryAtMs = deferred.observation.polling.retryAtMs;
    expect(retryAtMs).toBeGreaterThan(base);

    // The same backoff holds for the pipeline end.
    await pipeline.tick();
    expect(identity).toHaveBeenCalledTimes(readsAfterFailure);

    // The deadline passes: both ends read again, and neither one is deferred any longer.
    identity.mockResolvedValue(complete({ id: 'ACCOUNT_test', login: 'test-user' }));
    clock.mockReturnValue(retryAtMs! + 1);
    const released = await projects.getQueue({});
    expect(identity.mock.calls.length).toBeGreaterThan(readsAfterFailure);
    expect(released.observation.diagnostics.map(entry => entry.code)).not.toContain('QUEUE_READ_BACKOFF');
    const readsAfterDisplay = identity.mock.calls.length;
    const fresh = await queue.observe({});
    expect(identity.mock.calls.length).toBeGreaterThan(readsAfterDisplay);
    expect(fresh.observation.diagnostics.map(entry => entry.code)).not.toContain('QUEUE_READ_BACKOFF');
  });
});

describe('display reads never grant dispatch authority (T-Q3)', () => {
  it('(a) a display read followed by revalidateForDispatch makes the GitHub client receive new reads', async () => {
    const { f, projects } = await composed({ automation: true });
    const scan = await projects.observeQueue({});
    const candidate = scan.items.find(item => item.issueId !== null && item.eligible);
    expect(scan.observation.valid && scan.observation.enabled).toBe(true);
    expect(candidate).toBeDefined();

    await projects.getQueue({});
    const identityBefore = vi.mocked(f.github.getIdentity).mock.calls.length;
    const itemsBefore = vi.mocked(f.github.listProjectItems).mock.calls.length;

    const current = await projects.revalidateQueueForDispatch(scan, candidate!);

    expect(current).not.toBeNull();
    expect(vi.mocked(f.github.getIdentity).mock.calls.length).toBeGreaterThan(identityBefore);
    expect(vi.mocked(f.github.listProjectItems).mock.calls.length).toBeGreaterThan(itemsBefore);
  });

  it('(b) saveQueue with enabled: true on a Queue with only a display read rejects with QueueSummaryChanged until there is a fresh observation', async () => {
    const { f, projects } = await composed({ automation: false });
    const display = await projects.getQueue({});
    const command = (summaryHash: string | null, projectIds: readonly string[]) => ({ enabled: true, scope: { kind: 'account' as const, projectIds: [...projectIds] },
      ...(summaryHash ? { authorizedSummaryHash: summaryHash } : {}) });
    // Authority of the controller is not granted: the dispatch is paused until a fresh observation says otherwise.
    const authority = f.db.prepare("INSERT OR REPLACE INTO controller_authority(id,configured_account_id,observed_account_id,dispatch_paused,observed_at_ms) VALUES ('local','ACCOUNT_test','ACCOUNT_test',?,1)");
    authority.run(1);

    const rejected = await projects.saveQueue(command(display.observation.summaryHash, display.observation.scope.projectIds),
      { operationId: randomUUID(), expectedRevision: display.etag }).then(() => undefined, (error: unknown) => error);
    expect(rejected).toBeInstanceOf(QueueSummaryChanged);
    expect(rejected).toHaveProperty('code', 'QUEUE_SUMMARY_CHANGED');
    expect(f.storage.getGlobalConfiguration().view.settings.automation_enabled).toBe(false);

    // A fresh observation after the authority returns: the same command, now authorized by it, is accepted.
    authority.run(0);
    const fresh = await projects.observeQueue({});
    const saved = await projects.saveQueue(command(fresh.observation.summaryHash, fresh.observation.scope.projectIds),
      { operationId: randomUUID(), expectedRevision: fresh.etag });
    expect(saved.queue.enabled).toBe(true);
  });
});
