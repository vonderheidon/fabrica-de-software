import { describe, expect, it } from 'vitest';
import type { SettingsView, StoredExecutionProfile } from '#contracts';
import { filterProfiles } from './profile-collection.js';
import { guideProfileRequested, profileRoleLabels, profileSetupComplete, profileSetupRows } from './profile-roles.js';

const stored = (id: string, profile_type: StoredExecutionProfile['profile_type'], name: string): StoredExecutionProfile => ({
  id: `00000000-0000-4000-8000-00000000000${id}`, name, profile_type, executor: 'maestri-omp', provider: 'anthropic', model: 'claude-main', effort: 'high',
  guidance: '', revision: 1, created_at_ms: 1, updated_at_ms: 1, composition_version: null,
});
const implementer = stored('1', 'implementer', 'Implementador'), reviewer = stored('2', 'reviewer', 'Revisor'), guide = stored('3', 'guide', 'Guia');
const counts = (profiles: readonly StoredExecutionProfile[]) => ({ all: profiles.length, implementer: profiles.filter(p => p.profile_type === 'implementer').length,
  reviewer: profiles.filter(p => p.profile_type === 'reviewer').length, guide: profiles.filter(p => p.profile_type === 'guide').length });
const settings = (profiles: readonly StoredExecutionProfile[], completed: number | null = null): Pick<SettingsView, 'profiles' | 'profile_counts' | 'onboarding'> => ({
  profiles: [...profiles], profile_counts: counts(profiles),
  onboarding: { suppressed: false, completed_at_ms: completed, first_incomplete_step: null, prerequisites: [] },
});

describe('profile roles in the first setup', () => {
  it('AC-1: lists the three roles with the profile the factory created for each, ready to confirm', () => {
    expect(profileSetupRows(settings([implementer, reviewer, guide]))).toEqual([
      { role: 'implementer', label: 'Implementador', count: 1, profile: implementer },
      { role: 'reviewer', label: 'Revisor', count: 1, profile: reviewer },
      { role: 'guide', label: 'Guia', count: 1, profile: guide },
    ]);
  });

  it('AC-2: each pre-created profile can be opened to change its model and effort, and a missing one is offered for creation', () => {
    const rows = profileSetupRows(settings([implementer, reviewer]));
    expect(rows.map(row => [row.role, row.profile?.id ?? null])).toEqual([['implementer', implementer.id], ['reviewer', reviewer.id], ['guide', null]]);
  });

  it('AC-3: the setup cannot finish while any of the three roles has no profile', () => {
    expect(profileSetupComplete(counts([implementer, reviewer]))).toBe(false);
    expect(profileSetupComplete(counts([implementer, guide]))).toBe(false);
    expect(profileSetupComplete(counts([reviewer, guide]))).toBe(false);
    expect(profileSetupComplete(counts([implementer, reviewer, guide]))).toBe(true);
  });
});

describe('profile roles in the Perfis screen', () => {
  it('AC-4: the guide profile is named, listed and filtered like the others', () => {
    expect(profileRoleLabels.guide).toBe('Guia');
    const all = [implementer, reviewer, guide];
    expect(filterProfiles(all, { profileType: 'guide', query: '', modelKey: '' }).map(profile => profile.name)).toEqual(['Guia']);
  });
});

describe('guide profile on an install that finished the setup', () => {
  it('AC-5: asks for a guide profile only when the setup is finished and none exists', () => {
    expect(guideProfileRequested(settings([implementer, reviewer], 123))).toBe(true);
    expect(guideProfileRequested(settings([implementer, reviewer, guide], 123))).toBe(false);
    // During the first setup the setup itself asks for it.
    expect(guideProfileRequested(settings([implementer, reviewer], null))).toBe(false);
  });
});
