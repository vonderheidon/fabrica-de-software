import type { BoardCard, BoardItem, IssueSettingsSection, IssueSettingsWarning, IssueView, ProfileReference } from '#contracts';
import { readCriteria } from './issue-facts.js';
import type { Storage } from '../storage/index.js';

export type IssueLock = IssueSettingsSection['locked_reason'];
/** The cards the operator can execute: open in Backlog or Ready, free or already theirs, queued, or with a past attempt to rerun. */
const executable = new Set<BoardCard['situation']['code']>(['available', 'mine_available', 'queued', 'last_outcome']);

/** A card held back only by blockers (Disponível except blockers): it goes to the Fila Ready and has editable Ajustes, but Executar does not run it. */
const queueable = (situation: BoardCard['situation']): boolean => situation.code === 'blocked' && situation.queueable === true;

/**
 * Why the settings of the issue (or a command on it) cannot be taken now, or null. A running attempt locks them even when the card is no longer on the Board.
 * `queueing`: a move or the Ajustes, which a card held back only by blockers also takes; Executar passes false.
 */
export function lockOf(card: Pick<BoardCard, 'kind' | 'column' | 'situation'> | null, attemptActive: boolean, queueing: boolean): IssueLock {
  if (attemptActive) return 'attempt_active';
  if (!card) return 'not_in_board';
  return card.kind === 'issue' && (card.column === 'backlog' || card.column === 'ready') && (executable.has(card.situation.code) || (queueing && queueable(card.situation))) ? null : 'not_executable';
}

/** Objective and criteria exactly as the attempt will read them from the issue (its Agent Brief, else its body). */
export function contentOf(item: BoardItem | undefined): Pick<IssueView, 'objective' | 'criteria' | 'criteria_valid'> {
  if (!item?.issue || item.kind !== 'issue') return { objective: null, criteria: null, criteria_valid: false };
  const preview = readCriteria({ title: item.title, body: item.issue.body, agentBrief: item.issue.agentBrief ?? null });
  return { objective: preview.objective, criteria: preview.criteria.map(({ id, text }) => ({ id, text })), criteria_valid: preview.executable };
}

export function settingsSection(storage: Pick<Storage, 'getConfiguration' | 'getIssueSettings' | 'getProfileStates'>, projectId: string, issueId: string, locked: IssueLock): IssueSettingsSection {
  const { configuration, profiles } = storage.getConfiguration(projectId).view;
  const stored = storage.getIssueSettings(projectId, issueId);
  const live = (role: 'implementer' | 'reviewer'): ProfileReference[] => profiles.filter(profile => profile.profile_type === role).map(({ id, name }) => ({ id, name }));
  const referenced = [configuration.implementer_profile_id, configuration.reviewer_profile_id, stored.saved?.implementer_profile_id ?? null, stored.saved?.reviewer_profile_id ?? null]
    .filter((id): id is string => id !== null);
  const states = new Map(storage.getProfileStates([...new Set(referenced)]).map(state => [state.id, state]));
  const reference = (id: string | null): ProfileReference | null => {
    const state = id === null ? undefined : states.get(id);
    return state ? { id: state.id, name: state.name } : null;
  };
  const warnings: IssueSettingsWarning[] = [];
  for (const role of ['implementer', 'reviewer'] as const) {
    const id = stored.saved?.[`${role}_profile_id`] ?? null;
    const state = id === null ? undefined : states.get(id);
    if (state?.deleted) warnings.push({ code: 'PROFILE_DELETED', role, profile_id: state.id, profile_name: state.name });
  }
  return {
    editable: locked === null, locked_reason: locked, saved: stored.saved, etag: stored.etag,
    project_default: { delivery_mode: configuration.default_delivery_mode, delivery_branch: configuration.delivery_branch ?? null,
      implementer_profile: reference(configuration.implementer_profile_id), reviewer_profile: reference(configuration.reviewer_profile_id), guidance: configuration.guidance },
    profiles: { implementer: live('implementer'), reviewer: live('reviewer') },
    warnings,
  };
}
