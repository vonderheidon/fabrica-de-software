// Run with Playwright MCP browser_run_code_unsafe({ filename: 'tests/browser/onboarding-regressions.playwright.js' }).
// Requires the built application at the current page origin; no configuration is saved.
async (page) => {
  const selectCustom = async (control, value) => {
    await control.click();
    await control.locator('..').locator(`.custom-select-options > button[data-value=${JSON.stringify(value)}]`).click();
  };
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const origin = new URL(page.url()).origin;
  const session = await page.request.post(`${origin}/api/v1/session`, { headers: { 'X-Factory-Client': 'web', origin }, data: {} });
  assert(session.ok(), 'The local controller must provide a browser session');
  const response = await page.request.get(`${origin}/api/v1/settings`);
  assert(response.ok(), 'The local controller must provide the settings fixture');
  const settings = await response.json();
  settings.settings.projects_root = '/projetos';
  settings.profiles = [];
  settings.profile_counts = { all: 0, implementer: 0, reviewer: 0 };
  settings.onboarding = { suppressed: false, completed_at_ms: null, first_incomplete_step: 'profiles', prerequisites: [] };
  settings.projects_folder = { container_path: '/projetos', host_path: '/home/aluno/Dev/projetos', state: 'ready', diagnostic: null };
  const catalog = {
    state: 'loaded', executor: 'maestri-omp', executor_version: 'regression-fixture', observed_at_ms: 1,
    models: [
      { provider: 'test-a', provider_name: 'Test A', model: 'model-a', model_name: 'Model A', efforts: ['low', 'high'] },
      { provider: 'test-b', provider_name: 'Test B', model: 'model-b', model_name: 'Model B', efforts: [] },
    ],
  };
  const errors = [];
  const onPageError = error => errors.push(error.message);
  page.on('pageerror', onPageError);
  const unexpectedWrites = [];
  const apiHandler = async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/session') { await route.continue(); return; }
    if (request.method() !== 'GET') {
      unexpectedWrites.push(`${request.method()} ${path}`);
      await route.abort();
      return;
    }
    if (path === '/api/v1/settings') {
      await route.fulfill({ json: settings, headers: { etag: response.headers().etag ?? '"regression"' } });
      return;
    }
    if (path === '/api/v1/settings/execution-options') { await route.fulfill({ json: catalog }); return; }
    // Other panels must not invoke real integrations while this UI regression runs.
    await route.fulfill({ status: 503, json: { code: 'CONTROLLED_TEST_RESOURCE', message: 'Outside this UI fixture' } });
  };
  await page.route('**/api/v1/**', apiHandler);
  const passed = [];
  try {
    await page.goto(`${origin}/#principal/dashboard?dialog=initial-setup`);
    await page.reload();
    const dialog = page.getByRole('dialog');
    // The wizard has no tools or GitHub step and opens on the first unconfirmed one (profiles in this fixture).
    await dialog.getByRole('button', { name: 'Criar perfil de Implementador', exact: true }).waitFor();
    assert(await dialog.getByRole('button', { name: /Ferramentas|Conectar GitHub/ }).count() === 0, 'The wizard must not offer the removed tools and GitHub steps');
    assert(await dialog.getByRole('button', { name: /Conectar (Claude|ChatGPT)/ }).count() === 0, 'The wizard must not offer AI sign-in again');
    assert(await dialog.getByText('Etapa 2 de 2', { exact: true }).isVisible(), 'The wizard must have two steps and open on the second one here');
    passed.push('Wizard has only folder and profiles steps and opens on the first unconfirmed one');

    await dialog.getByRole('button', { name: 'Pasta dos projetos Confirmada', exact: true }).click();
    await dialog.getByText('/home/aluno/Dev/projetos', { exact: true }).waitFor();
    passed.push('Persisted folder confirmation can be revisited without another query');

    await dialog.getByRole('button', { name: 'Confirmar e continuar', exact: true }).click();
    await dialog.getByRole('button', { name: 'Criar perfil de Implementador', exact: true }).click();
    const name = dialog.locator('#profile-name');
    await name.fill('Implementador');
    await name.press('End');
    await name.pressSequentially(' principal');
    assert(await name.inputValue() === 'Implementador principal', 'Repeated name changes must keep the form mounted and preserve text');
    await selectCustom(dialog.locator('#profile-provider'), 'test-a');
    await selectCustom(dialog.locator('#profile-model'), 'model-a');
    await selectCustom(dialog.locator('#profile-effort'), 'high');
    await dialog.locator('#profile-guidance').fill('Mudanças pequenas');
    await dialog.locator('#profile-guidance').press('End');
    await dialog.locator('#profile-guidance').pressSequentially(' e verificáveis');
    assert(await dialog.locator('#profile-guidance').inputValue() === 'Mudanças pequenas e verificáveis', 'Guidance must survive repeated input events');
    assert(await dialog.locator('#profile-effort').getAttribute('data-value') === 'high', 'Effort must survive subsequent input events');
    passed.push('Confirmed folder allows advancing and name, model, effort and guidance survive repeated edits');

    await selectCustom(dialog.locator('#profile-provider'), 'test-b');
    assert(await dialog.locator('#profile-model').getAttribute('data-value') === '', 'Changing provider must clear an incompatible model');
    await selectCustom(dialog.locator('#profile-model'), 'model-b');
    assert(await dialog.locator('#profile-effort').getAttribute('data-value') === '', 'Models without effort choices must retain the empty effort selection');
    assert(await name.inputValue() === 'Implementador principal', 'Changing provider must preserve the name');
    assert(await dialog.locator('#profile-guidance').inputValue() === 'Mudanças pequenas e verificáveis', 'Changing provider must preserve guidance');
    assert(await dialog.isVisible(), 'The wizard must remain visible after all edits');
    assert(errors.length === 0, `Unexpected page errors: ${errors.join('; ')}`);
    assert(unexpectedWrites.length === 0, `Unexpected mutations: ${unexpectedWrites.join('; ')}`);
    passed.push('Changing provider clears incompatible choices without crashing or losing unrelated fields');
    return { passed, pageErrors: errors, unexpectedWrites };
  } finally {
    page.off('pageerror', onPageError);
    await page.unroute('**/api/v1/**', apiHandler);
  }
}
