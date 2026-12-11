import type { ProfileCounts, ProfileType, SettingsView, StoredExecutionProfile } from '#contracts';

/** Roles of an execution profile, in the order the operator sees them. */
export const profileRoles: readonly ProfileType[] = ['implementer', 'reviewer', 'guide'];

export const profileRoleLabels: Readonly<Record<ProfileType, string>> = { implementer: 'Implementador', reviewer: 'Revisor', guide: 'Guia' };

export const profileRoleSymbols: Readonly<Record<ProfileType, string>> = { implementer: '✦', reviewer: '◉', guide: '✧' };

export interface ProfileSetupRow {
  readonly role: ProfileType;
  readonly label: string;
  readonly count: number;
  /** The profile to confirm or edit; `null` when the role has none and is offered for creation. */
  readonly profile: StoredExecutionProfile | null;
}

/** One row per role for the profiles step of the first setup. */
export function profileSetupRows(view: Pick<SettingsView, 'profiles' | 'profile_counts'>): ProfileSetupRow[] {
  return profileRoles.map(role => ({ role, label: profileRoleLabels[role], count: view.profile_counts[role],
    profile: view.profiles.find(profile => profile.profile_type === role) ?? null }));
}

/** The first setup only concludes with a profile for every role. */
export function profileSetupComplete(counts: ProfileCounts): boolean {
  return profileRoles.every(role => counts[role] > 0);
}

/**
 * An install that finished the setup before the Guia existed has no guide profile: the Guia asks for one before it opens.
 * The pipeline does not need it, so nothing else is blocked.
 */
export function guideProfileRequested(view: Pick<SettingsView, 'onboarding' | 'profile_counts'>): boolean {
  return view.onboarding.completed_at_ms !== null && view.profile_counts.guide === 0;
}
