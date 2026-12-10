import { expect, it, vi } from 'vitest';
import { publicationFixture } from '../fixtures/publication.js';
import { createClient } from '../../apps/controller/src/modules/github/client.js';
import { GraphQLReader, type GhRunner } from '../../apps/controller/src/modules/github/transport.js';

for (const point of ['review-stage', 'review-launch'] as const) for (const invalidations of [1, 2]) {
  it(`resumes ${point} after ${invalidations} stale observations without duplicate work`, async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const f = await publicationFixture();
    try {
      let rejected = 0;
      const record = f.storage.recordAuthority.bind(f.storage);
      vi.spyOn(f.storage, 'recordAuthority').mockImplementation((id, stamp, observation) => {
        const atPoint = (point === 'review-stage' && f.status().phase === 'reviewing' && vi.mocked(f.workspaces.materializeReview).mock.calls.length === 0)
          || (point === 'review-launch' && vi.mocked(f.workspaces.materializeReview).mock.calls.length > 0);
        if (rejected < invalidations && atPoint) {
          rejected++;
          f.db.prepare('UPDATE attempts SET revision=revision+1 WHERE id=?').run(id);
        }
        return record(id, stamp, observation);
      });
      await f.implement();
      expect(rejected).toBe(invalidations);
      expect(f.status().suspension).toBeNull();
      expect(f.execution.startPassage).toHaveBeenCalledTimes(invalidations === 1 ? 2 : 1);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
      await f.pipeline.tick(); await f.pipeline.drain();
      expect(f.execution.startPassage).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(Date.now() + 16000);
      await f.pipeline.tick(); await f.pipeline.drain();
      expect(f.execution.startPassage).toHaveBeenCalledTimes(2);
      expect(f.workspaces.prepareAttempt).toHaveBeenCalledTimes(1);
      expect(f.workspaces.materializeReview).toHaveBeenCalledTimes(1);
      expect(f.storage.getEffects(f.attemptId).filter(effect => effect.kind === 'project_status' && effect.state === 'confirmed')).toHaveLength(2);
      expect(f.logFailure).not.toHaveBeenCalledWith('AUTHORITY_OBSERVATION_STALE');
    } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
  });
}

it.each(['correction', 'correction-stage'] as const)('resumes %s without a second round or replacement passage', async point => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    await f.implement();
    let rejected = 0;
    const record = f.storage.recordAuthority.bind(f.storage);
    vi.spyOn(f.storage, 'recordAuthority').mockImplementation((id, stamp, observation) => {
      if (rejected < 2 && (point === 'correction' || f.status().phase === 'implementing')) {
        rejected++;
        f.db.prepare('UPDATE attempts SET revision=revision+1 WHERE id=?').run(id);
      }
      return record(id, stamp, observation);
    });
    await f.approve(false);
    expect(rejected).toBe(2);
    expect(f.execution.continuePassage).not.toHaveBeenCalled();
    expect(f.status().suspension).toBeNull();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.execution.continuePassage).toHaveBeenCalledTimes(1);
    expect(f.persistence.getPassage({ passageId: f.status().passageId }).binding.round).toBe(2);
    clock.mockReturnValue(Date.now() + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.execution.continuePassage).toHaveBeenCalledTimes(1);
    expect(f.workspaces.prepareAttempt).toHaveBeenCalledTimes(1);
    expect(f.logFailure).not.toHaveBeenCalledWith('AUTHORITY_OBSERVATION_STALE');
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it.each(['cancel', 'close', 'assignee', 'status', 'partial'] as const)('does not resume stale work after %s revokes authority', async change => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    let rejected = 0;
    const record = f.storage.recordAuthority.bind(f.storage);
    vi.spyOn(f.storage, 'recordAuthority').mockImplementation((id, stamp, observation) => {
      if (rejected++ < 2) f.db.prepare('UPDATE attempts SET revision=revision+1 WHERE id=?').run(id);
      return record(id, stamp, observation);
    });
    await f.implement();
    expect(f.execution.startPassage).toHaveBeenCalledTimes(1);
    const effects = f.mutateEffect.mock.calls.length;
    if (change === 'cancel') await f.pipeline.cancelAttempt(f.attemptId, {}, f.context());
    if (change === 'close') await f.pipeline.close();
    if (change === 'assignee') f.issue.assignees = [];
    if (change === 'status') f.issue.memberships[0]!.statusValues[0]!.optionId = 'BACKLOG';
    if (change === 'partial') f.issueReader.mockResolvedValue({ state: 'partial', data: f.issue, diagnostics: [], retryAtMs: null });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.execution.startPassage).toHaveBeenCalledTimes(1);
    expect(f.mutateEffect).toHaveBeenCalledTimes(effects);
    if (change === 'cancel' || change === 'assignee') expect(f.status().result).toBe('cancelled');
    if (change === 'status') expect(f.status().suspension).toBe('KANBAN_DIVERGENCE');
    if (change === 'partial') expect(f.status().suspension).toBe('AUTHORITY_UNAVAILABLE');
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it('accepts an official result while the authority read is incomplete and advances only after authority returns', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    const reader = f.issueReader.getMockImplementation()!;
    // The watch read fails; the read made while the official result is checked succeeds.
    let checkingResult = false;
    vi.mocked(f.issueReader).mockImplementation(async (id, purpose) => purpose === 'observation' && !checkingResult
      ? { state: 'partial', data: null, diagnostics: [], retryAtMs: null } : reader(id, purpose));
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBe('AUTHORITY_UNAVAILABLE');
    const binding = f.persistence.getPassage({ passageId: f.status().passageId }).binding;
    checkingResult = true;
    await expect(f.pipeline.validatePassageScope(binding)).resolves.toBeUndefined();
    checkingResult = false;
    await f.implement();
    expect(f.persistence.getResult({ passageId: binding.passageId })).not.toBeNull();
    expect(f.execution.startPassage).toHaveBeenCalledTimes(1);
    vi.mocked(f.issueReader).mockImplementation(reader);
    clock.mockReturnValue(base + 32000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBeNull();
    expect(f.execution.startPassage).toHaveBeenCalledTimes(2);
    vi.mocked(f.issueReader).mockImplementation(async (id, purpose) => purpose === 'observation'
      ? { state: 'partial', data: null, diagnostics: [], retryAtMs: null } : reader(id, purpose));
    clock.mockReturnValue(base + 48000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBe('AUTHORITY_UNAVAILABLE');
    await f.approve(false);
    expect(f.execution.continuePassage).not.toHaveBeenCalled();
    vi.mocked(f.issueReader).mockImplementation(reader);
    clock.mockReturnValue(base + 64000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBeNull();
    expect(f.execution.continuePassage).toHaveBeenCalledTimes(1);
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it('publishes a review approved during an incomplete authority read only after authority returns', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    await f.implement();
    const reader = f.issueReader.getMockImplementation()!;
    vi.mocked(f.issueReader).mockImplementation(async (id, purpose) => purpose === 'observation'
      ? { state: 'partial', data: null, diagnostics: [], retryAtMs: null } : reader(id, purpose));
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBe('AUTHORITY_UNAVAILABLE');
    const effects = f.mutateEffect.mock.calls.length;
    await f.approve();
    expect(f.mutateEffect).toHaveBeenCalledTimes(effects);
    expect(f.status().result).toBeNull();
    vi.mocked(f.issueReader).mockImplementation(reader);
    clock.mockReturnValue(base + 32000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.status().suspension).toBeNull();
    expect(f.mutateEffect.mock.calls.length).toBeGreaterThan(effects);
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it('observes the authority and the scope of an active attempt with one GitHub read per watch cycle', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    expect(f.storage.getAuthorityCandidates()).toEqual([f.attemptId]);
    expect(f.storage.getScopeCandidates()).toHaveLength(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
    f.issueReader.mockClear();

    await f.pipeline.tick(); await f.pipeline.drain();

    expect(f.issueReader.mock.calls.map(([, purpose]) => purpose)).toEqual(['observation']);
    expect(f.status().suspension).toBeNull();

    // The next cycle reads again: the shared read never outlives its cycle.
    clock.mockReturnValue(Date.now() + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(f.issueReader.mock.calls.map(([, purpose]) => purpose)).toEqual(['observation', 'observation']);
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it('costs one GraphQL request per watch cycle of an active attempt, counted at the GitHub client end to end', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await publicationFixture();
  try {
    const { repository, memberships, assignees } = f.issue; const mapping = memberships[0]!;
    const account = assignees[0]!;
    const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
    const wireRepository = { id: repository.id, name: repository.name, url: repository.url, isArchived: repository.isArchived, isPrivate: repository.isPrivate, owner: repository.owner, defaultBranchRef: { name: repository.defaultBranch } };
    const answer = { data: {
      viewer: account,
      node: { __typename: 'Issue', id: f.issue.id, number: f.issue.number, title: f.issue.title, body: f.issue.body, state: f.issue.state, url: f.issue.url, repository: wireRepository,
        assignees: page(assignees), labels: page(f.issue.labels.map(name => ({ name }))), blockedBy: page([]), comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
        projectItems: page([{ id: mapping.itemId, isArchived: false, project: { id: mapping.projectId }, fieldValues: page(mapping.statusValues.map(value => ({ id: `VALUE_${value.optionId}`,
          __typename: 'ProjectV2ItemFieldSingleSelectValue', field: { id: value.fieldId }, optionId: value.optionId, name: value.name }))) }]) },
      project: { __typename: 'ProjectV2', id: f.project.project.id, number: f.project.project.number, title: f.project.project.title, url: f.project.project.url, closed: false,
        owner: { __typename: 'Organization', ...f.project.project.owner },
        fields: page(f.project.singleSelectFields.map(field => ({ __typename: 'ProjectV2SingleSelectField', ...field }))) },
    } };
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    const runner: GhRunner = async input => {
      requests.push(JSON.parse(input) as { query: string; variables: Record<string, unknown> });
      return { exitCode: 0, stdout: `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(answer)}` };
    };
    // The pipeline of the composition reads the issue through the real GitHub client, over a GraphQL runner that counts every request.
    f.github.getIssueObservation = createClient(new GraphQLReader(runner)).getIssueObservation;
    expect(f.storage.getAuthorityCandidates()).toEqual([f.attemptId]);
    expect(f.storage.getScopeCandidates()).toHaveLength(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);

    await f.pipeline.tick(); await f.pipeline.drain();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.query).toContain('query FactoryIssueObservation');
    expect(f.status().suspension).toBeNull();

    // The next cycle asks again, once: the shared read never outlives its cycle.
    clock.mockReturnValue(Date.now() + 16000);
    await f.pipeline.tick(); await f.pipeline.drain();
    expect(requests).toHaveLength(2);
  } finally { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
});
