import type { RepositoryReference } from '#contracts';
import type { GitHub, GitHubBeforeSendContext } from '../github/index.js';
import type { Storage } from '../storage/index.js';
import type { Workspaces } from '../workspaces/index.js';
import { setupLabels } from './matt-setup.js';

/**
 * What the setup of an existing repository does the same way wherever it runs — the import by URL and Configurar fluxo: the commit of the files, the labels and the
 * confirmation of the remote it acts on. The files' policy differs between them (what is kept, what is replaced) and stays with each caller, and so does the GitHub
 * Project, which `board-setup.ts` already shares.
 */
export const SETUP_COMMIT_MESSAGE = 'chore: configura engenharia inicial do projeto';

export interface SetupRemote { accountId: string; repoOwnerId: string; repoName: string; visibility: 'private' | 'public' }

/** The repository (by ID) and the active account as GitHub reports them now, or null when either is not confirmed or they do not match what is registered. */
export async function confirmSetupRemote(
  github: Pick<GitHub, 'getRepository' | 'getIdentity'>,
  storage: Pick<Storage, 'getSettings'>,
  reference: RepositoryReference,
  repositoryId: string,
): Promise<SetupRemote | null> {
  const [repoResult, identity] = await Promise.all([github.getRepository(reference), github.getIdentity()]);
  const repoData = repoResult.state === 'complete' ? repoResult.data : null;
  const accountId = storage.getSettings().account_id ?? (identity.state === 'complete' ? identity.data?.id ?? null : null);
  if (!repoData || repoData.id !== repositoryId || !accountId || (identity.state === 'complete' && identity.data && identity.data.id !== accountId)) return null;
  return { accountId, repoOwnerId: repoData.owner.id, repoName: repoData.name, visibility: repoData.isPrivate ? 'private' : 'public' };
}

/** Commits the files the setup changes onto the base branch and returns the commit; with no files there is nothing to commit and the result is null. */
export async function commitSetupFiles(
  workspaces: Pick<Workspaces, 'commitBaseSetupFiles'>,
  input: { root: string; baseBranch: string; files: readonly { path: string; content: string }[] },
): Promise<string | null> {
  if (input.files.length === 0) return null;
  return (await workspaces.commitBaseSetupFiles({ root: input.root, baseBranch: input.baseBranch, files: input.files, message: SETUP_COMMIT_MESSAGE })).commitSha;
}

/** Creates the setup labels (triage and wayfinder) the repository lacks, and reports whether GitHub confirmed them (with the reason it gave when not). */
export async function ensureSetupLabels(
  github: Pick<GitHub, 'ensureRepositoryLabels'>,
  input: { operationId: string; repositoryId: string; remote: SetupRemote; authorize: (context?: GitHubBeforeSendContext) => Promise<void> },
): Promise<{ confirmed: true } | { confirmed: false; reason: string | null }> {
  const { remote } = input;
  const result = await github.ensureRepositoryLabels(
    { operationId: input.operationId, repositoryId: input.repositoryId, remote: { ownerId: remote.repoOwnerId, name: remote.repoName, visibility: remote.visibility } },
    remote.accountId,
    setupLabels,
    input.authorize,
  );
  return result.state === 'confirmed' ? { confirmed: true } : { confirmed: false, reason: result.reason };
}
