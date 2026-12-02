import type { GitHubQueryResult } from '#contracts';
import type { CommitIdentitySource } from './client.js';

/** Author and committer of the commits of the factory and of its agents. */
export interface CommitIdentity { name: string; email: string }

export class CommitIdentityError extends Error {
  constructor() { super('COMMIT_IDENTITY_UNAVAILABLE'); this.name = 'CommitIdentityError'; }
}

export interface CommitIdentityDependencies {
  linkedAccount(): { id: string; login: string } | null;
  getCommitIdentity(): Promise<GitHubQueryResult<CommitIdentitySource>>;
}

/** The noreply address GitHub attributes to the account: it carries the numeric id, so a renamed login keeps its commits. */
export const noreplyEmail = (databaseId: number, login: string) => `${databaseId}+${login}@users.noreply.github.com`;

/**
 * Identity of the linked account, or `null` while no account is linked. The numeric id never changes, so it is read once
 * per linked account; an unreadable id of a linked account is an error, never a generic identity.
 */
export function createCommitIdentity(dependencies: CommitIdentityDependencies): () => Promise<CommitIdentity | null> {
  let resolved: { accountId: string; identity: CommitIdentity } | null = null;
  return async () => {
    const linked = dependencies.linkedAccount();
    if (!linked) return null;
    if (resolved?.accountId === linked.id && resolved.identity.name === linked.login) return resolved.identity;
    const observed = await dependencies.getCommitIdentity().catch(() => null);
    // The active gh account must be the linked one: the id would otherwise belong to someone else.
    if (!observed || observed.state !== 'complete' || !observed.data || observed.data.id !== linked.id) throw new CommitIdentityError();
    resolved = { accountId: linked.id, identity: { name: observed.data.login, email: noreplyEmail(observed.data.databaseId, observed.data.login) } };
    return resolved.identity;
  };
}
