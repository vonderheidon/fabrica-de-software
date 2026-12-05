import { expect, it } from 'vitest';
import { prerequisites } from './configuration-reads.js';

const base = { implementer_profile_id: 'i', reviewer_profile_id: 'r', github_project: null } as const;
const remote = (config: Parameters<typeof prerequisites>[0], notes: string[] = []) => prerequisites(config, notes).find(item => item.code === 'REMOTE_UNCONFIRMED');

it('names the repository GitHub could not find for a local folder', () => {
  const item = remote({ ...base, source: { kind: 'local', location: '/projetos/app' } }, ['REMOTE_UNCONFIRMED', 'REMOTE_REPOSITORY:acme/app']);
  expect(item?.message).toBe('O repositório acme/app não foi encontrado no GitHub, ou a conta conectada não tem acesso a ele.');
  expect(item?.recovery).toContain('git remote set-url origin');
});
it('keeps the generic message when the folder has no GitHub remote', () => {
  expect(remote({ ...base, source: { kind: 'local', location: '/projetos/app' } })?.message).toBe('A origem GitHub do projeto ainda não foi confirmada.');
});
