// Playwright function for a built UI origin. All API responses are controlled.
// Próximos candidatos read the rotation order of the Quadro snapshots: no call to GitHub-backed routes, and no write.
async (page) => {
  const origin = new URL(page.url()).origin;
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  const projectId = 'abcdef12-1234-4123-8123-123456789012';
  const epoch = 1792432190073;
  const candidate = { project_id: projectId, project_name: 'teste667', issue_id: 'issue', number: 1, title: 'Criar landing page estática básica para Aula IA', observed_at_ms: epoch };
  let state = 'no_snapshot', enabled = false, candidates = [], availableCount = 0, retryAtMs = null;
  const writes = [];
  const summary = () => ({ stage_activity: null, account: { id: 'account', login: 'octocat', observed_id: 'account', observed_at_ms: epoch }, host: { designated: 'host', current: 'host', matches: true },
    automation: { enabled, dispatch_paused: false, project_enabled: true }, active_attempt: null, active_attempt_count: 0,
    next_candidates: candidates, candidate_observation: { state, requires_revalidation: true, order: 'observed_queue_order', has_more: false, available_count: availableCount, retry_at_ms: retryAtMs },
    recent_results: [], impediments: [], integration_status: { kind: 'maestri_native', state: 'not_checked', observation: null, proves_provider_execution: false }, event_cursor: '1' });
  const handler = async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const reply = json => route.fulfill({ json });
    if (path === '/api/v1/session') return reply({ csrf_token: 'c'.repeat(43), instance_id: projectId });
    if (request.method() !== 'GET') { writes.push(`${request.method()} ${path}`); return route.abort(); }
    if (path === '/api/v1/events') return reply({ items: [], has_more: false, next_cursor: null, event_cursor: '1' });
    if (path === '/api/v1/projects') return reply({ items: [], has_more: false, next_cursor: null, event_cursor: '1' });
    if (path === '/api/v1/operation') return reply(summary());
    if (path === '/api/v1/attempts') return reply({ items: [], has_more: false, next_cursor: null, event_cursor: '1' });
    return route.fulfill({ status: 503, json: { code: 'CONTROLLED_TEST_RESOURCE', message: 'Fora deste cenário de teste.' } });
  };
  await page.route('**/api/v1/**', handler);
  const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Próximos candidatos', exact: true }) });
  try {
    await page.goto(`${origin}/#principal/dashboard`);
    await section.getByText('Sincronize para ver os candidatos', { exact: false }).waitFor();
    assert(!(await section.innerText()).includes('Fila Ready vazia'), 'Sem snapshot, a fila não pode ser descrita como vazia');
    state = 'recorded'; candidates = [candidate]; availableCount = 2;
    await page.reload();
    await section.getByText(candidate.title, { exact: false }).waitFor();
    let text = await section.innerText();
    assert(text.includes('#1 ·') && text.includes('teste667 · Fila Ready'), 'O candidato deve mostrar número, projeto e a Fila Ready');
    assert(text.includes('nenhum início automático'), 'Com a esteira pausada o Principal deve avisar que nada inicia sozinho');
    assert(text.includes('2 cards disponíveis'), 'A contagem de disponíveis deve aparecer');
    await page.screenshot({ path: '.playwright-mcp/dashboard-candidates-desktop.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile dashboard must fit viewport');
    await page.screenshot({ path: '.playwright-mcp/dashboard-candidates-mobile.png', fullPage: true });
    enabled = true;
    await page.reload();
    await section.getByText(candidate.title, { exact: false }).waitFor();
    text = await section.innerText();
    assert(!text.includes('nenhum início automático'), 'Com a esteira ligada o aviso de pausa não se aplica');
    retryAtMs = Date.now() + 600_000;
    await page.reload();
    await page.getByRole('button', { name: 'Atualizar painel', exact: true }).waitFor();
    assert(await page.getByRole('button', { name: 'Atualizar painel', exact: true }).isDisabled(), 'Atualizar painel deve ficar desabilitado durante o rate limit');
    assert(writes.length === 0, 'The dashboard must not enable automation or dispatch attempts');
    return { passed: true, no_snapshot: true, order_from_rotation: true, rate_limit_disables_refresh: true, writes };
  } finally { await page.unroute('**/api/v1/**', handler); }
};
