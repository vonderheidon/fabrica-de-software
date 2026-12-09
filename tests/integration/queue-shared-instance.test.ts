import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueueSummaryChanged } from '../../apps/controller/src/modules/projects/index.js';
import { attemptFixture, complete, type AttemptFixture } from '../fixtures/attempt.js';

// SPEC §8: T-Q3. A completed display read never becomes the authority to enable the queue (I-2). The pipeline reads the Board, not the Queue.

const fixtures: AttemptFixture[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) await f.close();
});

/** The production composition (no override) over the doubles of the attempt fixture. The 1 s ticks are not faked in, so every read is explicit. */
async function composed(options: { automation: boolean }) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await attemptFixture();
  fixtures.push(f);
  if (options.automation) {
    const settings = f.storage.getGlobalConfiguration();
    f.storage.saveSettings({ operationId: randomUUID(), expectedRevision: settings.etag, body: { changes: { automation_enabled: true } }, changes: { automation_enabled: true } });
  }
  vi.mocked(f.github.listProjectItems).mockResolvedValue(complete([{ id: 'ITEM_test', archived: false, kind: 'issue', contentId: f.issue.id, title: f.issue.title, url: f.issue.url, executable: true }]));
  const { projects } = f.composition.modules;
  return { f, projects };
}

describe('display reads never grant enable authority (T-Q3)', () => {
  it('saveQueue with enabled: true on a Queue with only a display read rejects with QueueSummaryChanged until there is a fresh observation', async () => {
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
