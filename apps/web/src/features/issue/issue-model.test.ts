import { describe, expect, it } from 'vitest';
import type { IssueSettingsSection } from '#contracts';
import { draftOf, inputOf, isDirty, EMPTY_INPUT } from './issue-model.js';

const profile = (id: string, name = id) => ({ id, name });
const section = (saved: IssueSettingsSection['saved'] = null, change: Partial<IssueSettingsSection> = {}): IssueSettingsSection => ({
  editable: true, locked_reason: null, saved, etag: '"e"',
  project_default: { delivery_mode: 'icr', delivery_branch: null, implementer_profile: profile('i0'), reviewer_profile: profile('r0'), guidance: '' },
  profiles: { implementer: [profile('i0'), profile('i1')], reviewer: [profile('r0')] }, warnings: [], ...change,
});
const saved = (change: Partial<NonNullable<IssueSettingsSection['saved']>> = {}) => ({ ...EMPTY_INPUT, revision: 1, updated_at_ms: 1, ...change });

describe('Como executar', () => {
  it('starts on "Padrão do projeto" when nothing is saved, and on the saved settings otherwise', () => {
    expect(draftOf(section()).mode).toBe('project');
    expect(draftOf(section(saved({ delivery_mode: 'pr', implementer_profile_id: 'i1', delivery_branch: { kind: 'new', name: 'feat/x' }, guidance: 'g' })))).toEqual({
      mode: 'custom', deliveryMode: 'pr', implementer: 'i1', reviewer: '', branch: 'new', branchName: 'feat/x', guidance: 'g' });
  });

  it('leaves a deleted profile unselected, and still counts the form as changed so it can be saved without it', () => {
    const current = section(saved({ implementer_profile_id: 'gone' }), { warnings: [{ code: 'PROFILE_DELETED', role: 'implementer', profile_id: 'gone', profile_name: 'Antigo' }] });
    const draft = draftOf(current);
    expect(draft.implementer).toBe('');
    expect(isDirty(current, draft)).toBe(true);
  });

  it('only offers Salvar ajustes when there is something to save', () => {
    const none = section();
    expect(isDirty(none, draftOf(none))).toBe(false);
    expect(isDirty(none, { ...draftOf(none), mode: 'custom' })).toBe(false);
    expect(isDirty(none, { ...draftOf(none), mode: 'custom', guidance: 'x' })).toBe(true);
    const adjusted = section(saved({ guidance: 'x' }));
    expect(isDirty(adjusted, draftOf(adjusted))).toBe(false);
    expect(isDirty(adjusted, { ...draftOf(adjusted), mode: 'project' })).toBe(true);
    expect(isDirty(adjusted, { ...draftOf(adjusted), guidance: 'y' })).toBe(true);
  });

  it('turns the form into the command: empty choices stay with the project default, the branch name is optional', () => {
    const base = draftOf(section());
    expect(inputOf({ ...base, mode: 'custom' })).toEqual(EMPTY_INPUT);
    expect(inputOf({ ...base, deliveryMode: 'commit', implementer: 'i1', branch: 'new', branchName: '  feat/x ', guidance: ' g ' })).toEqual({
      delivery_mode: 'commit', implementer_profile_id: 'i1', reviewer_profile_id: null, delivery_branch: { kind: 'new', name: 'feat/x' }, guidance: 'g' });
    expect(inputOf({ ...base, branch: 'new' }).delivery_branch).toEqual({ kind: 'new' });
    expect(inputOf({ ...base, branch: 'existing', branchName: 'ignorada' }).delivery_branch).toEqual({ kind: 'existing' });
  });
});
