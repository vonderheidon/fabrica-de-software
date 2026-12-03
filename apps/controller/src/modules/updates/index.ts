import { readFileSync } from 'node:fs';
import type { UpdateNoticeView } from '#contracts';

/** What the student runs on the computer (host), in the folder of the compose file, to move to the new release. */
export const updateCommands: readonly string[] = ['docker compose pull', 'docker compose up -d'];

export const releaseRepository = 'vonderheidon/fabrica-de-software';

const successTtlMs = 6 * 60 * 60_000;
// Unauthenticated GitHub allows 60 requests per hour per address: a failure is not retried on every page load.
const failureTtlMs = 15 * 60_000;
const lookupTimeoutMs = 5_000;

export interface UpdateDependencies {
  currentVersion: string;
  /** Tag of the repository's latest release, `null` while none is published. Rejects when it cannot be determined. */
  latestReleaseTag: () => Promise<string | null>;
  /** Receives only a code: lookup failures belong to the diagnostic log, never to the student. */
  logFailure: (code: string) => void;
  /** Receives a code that is information, not a failure (no release published yet). */
  logNotice: (code: string) => void;
  now?: () => number;
}

interface Version { core: [number, number, number]; prerelease: boolean }

function parseVersion(text: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] !== undefined } : null;
}

/** `latest` is newer than `current`: a greater number, or the final release of a prerelease. */
function isNewer(latest: Version, current: Version): boolean {
  for (let i = 0; i < 3; i++) if (latest.core[i] !== current.core[i]) return latest.core[i]! > current.core[i]!;
  return current.prerelease && !latest.prerelease;
}

export interface Updates {
  /** Never rejects: concurrent callers share one lookup and the result is reused until it expires. */
  notice(): Promise<UpdateNoticeView>;
}

export function createUpdates({ currentVersion, latestReleaseTag, logFailure, logNotice, now = Date.now }: UpdateDependencies): Updates {
  let cached: { view: UpdateNoticeView; expiresAtMs: number } | null = null;
  let inFlight: Promise<UpdateNoticeView> | null = null;
  const quiet: UpdateNoticeView = { available: false, current_version: currentVersion, latest_version: null, commands: [] };

  async function lookup(): Promise<{ view: UpdateNoticeView; ttlMs: number }> {
    try {
      const current = parseVersion(currentVersion);
      if (!current) throw new Error('UPDATE_CURRENT_VERSION_INVALID');
      const tag = await latestReleaseTag();
      if (tag === null) { logNotice('UPDATE_NO_RELEASE'); return { view: quiet, ttlMs: successTtlMs }; }
      const latest = parseVersion(tag);
      if (!latest) throw new Error('UPDATE_RELEASE_TAG_INVALID');
      const available = isNewer(latest, current);
      return { view: { available, current_version: currentVersion, latest_version: tag.trim().replace(/^v/, ''), commands: available ? [...updateCommands] : [] }, ttlMs: successTtlMs };
    } catch (error) {
      logFailure(error instanceof Error && /^UPDATE_[A-Z_]+$/.test(error.message) ? error.message : 'UPDATE_CHECK_FAILED');
      return { view: quiet, ttlMs: failureTtlMs };
    }
  }

  return {
    /** Never rejects: concurrent callers share one lookup and the result is reused until it expires. */
    async notice(): Promise<UpdateNoticeView> {
      if (cached && now() < cached.expiresAtMs) return cached.view;
      inFlight ??= lookup().then(({ view, ttlMs }) => { cached = { view, expiresAtMs: now() + ttlMs }; return view; }).finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}

/** Tag of the latest published release (GitHub already excludes drafts and prereleases); `null` while the repository has none. */
export async function fetchLatestReleaseTag(repository: string = releaseRepository, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const response = await fetchImpl(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'fabrica-update-check', 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(lookupTimeoutMs),
  });
  // 404 is GitHub's answer for a repository with no published release yet.
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('UPDATE_RELEASE_LOOKUP_REJECTED');
  const body: unknown = await response.json();
  const tag = typeof body === 'object' && body !== null && 'tag_name' in body ? body.tag_name : undefined;
  if (typeof tag !== 'string') throw new Error('UPDATE_RELEASE_TAG_INVALID');
  return tag;
}

/** Version of the running controller: the `version` of the installation's package.json. */
export function readInstalledVersion(packageJsonUrl: URL): string {
  const manifest: unknown = JSON.parse(readFileSync(packageJsonUrl, 'utf8'));
  const version = typeof manifest === 'object' && manifest !== null && 'version' in manifest ? manifest.version : undefined;
  if (typeof version !== 'string') throw new Error('UPDATE_CURRENT_VERSION_INVALID');
  return version;
}
