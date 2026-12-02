import { CaptureError } from './capture.js';

/** Identity of the linked GitHub account, `null` while none is linked. A linked account whose identity cannot be read rejects. */
export type CommitIdentityResolver = () => Promise<{ name: string; email: string } | null>;

/**
 * Author and committer of a commit the factory creates. Without a resolver or a linked account the generic identity of the
 * site is kept; with a linked account the commit is never created under a different name.
 */
export async function resolveCommitIdentity(resolver: CommitIdentityResolver | undefined, fallbackName: string, fallbackEmail: string): Promise<{ name: string; email: string }> {
  let identity: Awaited<ReturnType<CommitIdentityResolver>>;
  try { identity = (await resolver?.()) ?? null; }
  catch { throw new CaptureError('COMMIT_IDENTITY_UNAVAILABLE'); }
  return identity ?? { name: fallbackName, email: fallbackEmail };
}
