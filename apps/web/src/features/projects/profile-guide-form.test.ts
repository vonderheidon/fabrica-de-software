// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ProfileForm } from './ProfileForm.js';

const { metadata, config, retry } = vi.hoisted(() => ({ metadata: vi.fn(), config: { current: {} }, retry: vi.fn() }));
vi.mock('./useConfiguration.js', () => ({ useConfiguration: () => ({ load: config.current, retry, refreshError: null }) }));
vi.mock('../../api/http.js', async original => ({ ...await original<typeof import('../../api/http.js')>(), requestJsonWithMetadata: metadata, getControllerInstanceId: () => 'instance' }));
const guide = { id: '00000000-0000-4000-8000-000000000003', name: 'Guia', profile_type: 'guide', executor: 'maestri-omp', provider: 'anthropic', model: 'claude-main', effort: 'high', guidance: '', revision: 1, created_at_ms: 1, updated_at_ms: 1, composition_version: null };
const catalog = { state: 'loaded', executor: 'maestri-omp', executor_version: 'fixture', observed_at_ms: 1, models: [
  { provider: 'anthropic', provider_name: 'Claude', model: 'claude-main', model_name: 'Claude main', efforts: ['low', 'high'] }] };
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); sessionStorage.clear(); metadata.mockReset(); retry.mockReset();
  config.current = { status: 'ready', identity: 'global-settings', etag: '"one"', view: { settings: { installation_id: 'installation', account_id: null }, profiles: [guide] } };
  metadata.mockResolvedValue({ data: catalog, etag: '"one"' });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); sessionStorage.clear(); vi.unstubAllGlobals(); });

it('AC-4: the profile form offers the Guia role when creating a profile', async () => {
  await act(async () => root.render(createElement(ProfileForm, { projectId: null, profileId: null, initialProfileType: 'guide', onClose: vi.fn(), onSavingChange: vi.fn(), onSaved: vi.fn() })));
  const trigger = container.querySelector<HTMLButtonElement>('#profile-type')!;
  expect(trigger.textContent).toContain('Guia');
  await act(async () => trigger.click());
  const choices = [...document.body.querySelectorAll('button[aria-pressed]')].map(button => button.textContent);
  expect(choices).toEqual(['Implementador', 'Revisor', 'Guia']);
});

it('AC-4: an existing guide profile opens for editing with its role shown', async () => {
  await act(async () => root.render(createElement(ProfileForm, { projectId: null, profileId: guide.id, onClose: vi.fn(), onSavingChange: vi.fn(), onSaved: vi.fn() })));
  expect(container.textContent).toContain('Guia');
  expect(container.querySelector<HTMLInputElement>('#profile-name')!.value).toBe('Guia');
});
