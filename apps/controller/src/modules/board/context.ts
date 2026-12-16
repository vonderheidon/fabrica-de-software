import { createHash } from 'node:crypto';
import type { BoardItem, MapChildren, ProjectConfiguration } from '#contracts';
import type { Storage } from '../storage/index.js';
import type { GitHub } from '../github/index.js';
import type { ProjectRule } from './situation.js';

export type BoardGitHub = Pick<GitHub, 'getProject' | 'listBoardItems' | 'listMapChildren' | 'invalidateProject' | 'isQuotaLow'> & Partial<Pick<GitHub, 'getIssueObservation' | 'mutateOperatorCommand' | 'getBoardIssue' | 'getIssueAgentBrief' | 'countProjectIssues' | 'getProjectWorkflows'>>;
export type Mapping = NonNullable<ProjectConfiguration['github_project']>;

/** What the controller last read of one project: the open columns, Done once expanded, and how trustworthy it is. */
export interface Snapshot {
  revision: number;
  fingerprint: string;
  items: BoardItem[];
  done: BoardItem[] | null;
  /** The sub-issues of each open `wayfinder:map` of `items`, by issue id: read with the same sync, only in memory. */
  maps: Map<string, MapChildren>;
  /** The sub-issues of each open Spec of `items`, by issue id: the closed ones and those outside the Project included. */
  specs: Map<string, MapChildren>;
  /** Whether the project has any issue, open or closed, in any Status; null until a sync could tell. Once true it stays true. */
  hasIssues: boolean | null;
  syncedAtMs: number | null;
  state: 'synced' | 'partial' | 'rate_limited' | 'unavailable';
  retryAtMs: number | null;
  mappingValid: boolean;
  /** A refresh owed after an attempt failed: the automatic dispatch ignores the project's old cards until a read succeeds. */
  stale: boolean;
  /** The "Item closed" workflow of the GitHub Project as the last read the operator asked for (Configurar fluxo, Sincronizar) found it; absent until one was made. Never read by the automatic reads. */
  itemClosedWorkflow?: 'on' | 'off';
}

/** What the parts of the Board (sync, rotation, cards, view, commands) share. */
export interface BoardContext {
  storage: Storage;
  github: BoardGitHub;
  now(): number;
  logFailure(code: string): void;
  snapshots: Map<string, Snapshot>;
  /** `blockedUntilMs`: no GitHub read or write before it (rate limit). */
  run: { blockedUntilMs: number; closed: boolean };
}

const QUOTA_SLOWDOWN = 4;
/** Identifiers: a stable ordinal order. */
export const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const NAME_COLLATOR = new Intl.Collator('pt-BR', { sensitivity: 'base' });
/** Names as the operator reads them (A–Z): ignores case and accents, so "água" and "Alpha" sort together and "beta" comes before "Zeta". */
export const compareNames = (a: string, b: string): number => NAME_COLLATOR.compare(a, b);
export const fingerprintOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function projectList(storage: Storage): { id: string; name: string }[] {
  const projects: { id: string; name: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = storage.listProjects({ limit: '100', ...(cursor ? { cursor } : {}) });
    projects.push(...page.items.map(({ id, name }) => ({ id, name })));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return projects;
}
export const hasActiveAttempt = (storage: Storage): boolean => storage.listAttempts({ result: 'active', limit: '1' }).items.length > 0;
export function ruleOf(ctx: BoardContext, configuration: ProjectConfiguration, mapping: Mapping): ProjectRule {
  return { mapping, repositoryId: configuration.source.repository_id ?? null, accountId: ctx.storage.getSettings().account_id };
}
/** The polling interval of the settings, slowed to a quarter of the rate while the GitHub quota is low. */
export function pollingIntervalMs(ctx: BoardContext): number {
  const interval = ctx.storage.getSettings().time_defaults.polling_interval_ms;
  return ctx.github.isQuotaLow() ? interval * QUOTA_SLOWDOWN : interval;
}
