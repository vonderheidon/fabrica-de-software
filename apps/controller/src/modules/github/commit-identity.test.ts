import { describe, expect, it, vi } from 'vitest';
import type { GitHubQueryResult } from '#contracts';
import { createCommitIdentity, noreplyEmail } from './commit-identity.js';
import type { CommitIdentitySource } from './client.js';

const complete = (data: CommitIdentitySource): GitHubQueryResult<CommitIdentitySource> => ({ state: 'complete', data, diagnostics: [], retryAtMs: null }) as GitHubQueryResult<CommitIdentitySource>;
const viewer = { id: 'U_kgDOAAAAAA', login: 'octocat', databaseId: 583231 };

describe('commit identity of the linked account', () => {
  it('uses the login and the noreply address that carries the numeric id', () => {
    expect(noreplyEmail(583231, 'octocat')).toBe('583231+octocat@users.noreply.github.com');
  });

  it('resolves the linked account once and keeps it while the link is unchanged', async () => {
    const getCommitIdentity = vi.fn(async () => complete(viewer));
    const identity = createCommitIdentity({ linkedAccount: () => ({ id: viewer.id, login: 'octocat' }), getCommitIdentity });
    expect(await identity()).toEqual({ name: 'octocat', email: '583231+octocat@users.noreply.github.com' });
    await identity();
    expect(getCommitIdentity).toHaveBeenCalledTimes(1);
  });

  it('reads again after the linked account changes', async () => {
    let linked = { id: viewer.id, login: 'octocat' };
    let observed = viewer;
    const identity = createCommitIdentity({ linkedAccount: () => linked, getCommitIdentity: async () => complete(observed) });
    await identity();
    linked = { id: 'U_other', login: 'hubot' }; observed = { id: 'U_other', login: 'hubot', databaseId: 42 };
    expect(await identity()).toEqual({ name: 'hubot', email: '42+hubot@users.noreply.github.com' });
  });

  it('is null while no account is linked, and rejects instead of using another account', async () => {
    const getCommitIdentity = vi.fn(async () => complete(viewer));
    expect(await createCommitIdentity({ linkedAccount: () => null, getCommitIdentity })()).toBeNull();
    expect(getCommitIdentity).not.toHaveBeenCalled();
    await expect(createCommitIdentity({ linkedAccount: () => ({ id: 'U_other', login: 'hubot' }), getCommitIdentity })()).rejects.toThrow('COMMIT_IDENTITY_UNAVAILABLE');
    const offline = createCommitIdentity({ linkedAccount: () => ({ id: viewer.id, login: 'octocat' }), getCommitIdentity: async () => { throw new Error('OFFLINE'); } });
    await expect(offline()).rejects.toThrow('COMMIT_IDENTITY_UNAVAILABLE');
  });
});
