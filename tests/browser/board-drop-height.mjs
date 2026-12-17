import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

// Real mouse drags on the Quadro: a column accepts the drop over its whole height, down to the bottom of the page.
const root = resolve(import.meta.dirname, '../..');
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, 'dist/web', req.url === '/' ? 'index.html' : `.${req.url.split('?')[0]}`);
    if (!path.startsWith(resolve(root, 'dist/web') + '/')) throw new Error('path');
    res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[extname(path)] ?? 'application/octet-stream');
    res.end(await readFile(path));
  } catch { res.statusCode = 404; res.end(); }
});
await new Promise(done => server.listen(4311, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true });
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const H = 1100;
const pid = id(50);
const time = { format_version: 1, polling_interval_ms: 15000, passage_active_time_ms: 1800000, question_ttl: { state: 'not_configured' } };
const settings = { settings: { id: 'local', installation_id: 'board-drop', account_id: 'account', projects_root: 'projects', automation_enabled: false, revision: 1, time_defaults: time, artifact_policy: { format_version: 1, automatic_deletion: false } }, profiles: [], profile_counts: { all: 0, implementer: 0, reviewer: 0 }, event_cursor: '1', onboarding: { suppressed: true, completed_at_ms: 1, first_incomplete_step: null, prerequisites: [] }, projects_folder: { container_path: '/projetos', host_path: null, state: 'ready', diagnostic: null } };
const card = (number, column) => ({ item_id: `ITEM_${number}`, kind: 'issue', issue_id: `I_${number}`, number, title: `Card ${number}`, url: `https://github.com/o/r/issues/${number}`, column, assignees: [], situation: { code: 'available' }, adjusted: false, triage: null, map: null, issue_version: 'a'.repeat(64) });
const board = columns => ({ project_id: pid, revision: 1, sync: { state: 'synced', synced_at_ms: 1, retry_at_ms: null }, pipeline: { enabled: false, busy: false, project_automation: true, queue_size: 0 },
  columns: { triage: [], maps: [], backlog: [], ready: [], in_progress: [], in_review: [], ...columns }, done: { expanded: false, loaded: false, cards: [] }, event_cursor: '1' });

async function scenario(columns, run) {
  const page = await browser.newPage({ viewport: { width: 1440, height: H } });
  const errors = []; const moves = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()); const reply = (json, status = 200) => route.fulfill({ status, json });
    if (route.request().resourceType() === 'eventsource') return route.fulfill({ contentType: 'text/event-stream', body: ': controlled\n\n' });
    if (url.pathname.endsWith('/session')) return reply({ csrf_token: 'c'.repeat(43), instance_id: id(99) });
    if (url.pathname.endsWith('/settings')) return reply(settings);
    if (url.pathname.endsWith('/first-use')) return reply({ step: null, github_linked: true, ai_connected: true });
    if (url.pathname === '/api/v1/projects') return reply({ items: [{ id: pid, name: 'Projeto' }], has_more: false, next_cursor: null, event_cursor: '1' });
    if (url.pathname.endsWith('/board')) return reply(board(columns));
    if (url.pathname.endsWith('/status')) { moves.push(JSON.parse(route.request().postData()).to); return reply({ operation_id: id(7), result: 'moved' }); }
    return reply({ items: [], has_more: false, next_cursor: null, event_cursor: '1' });
  });
  try {
    await page.goto(`http://127.0.0.1:4311/#principal/quadro?projectId=${pid}`);
    await page.getByRole('region', { name: 'Ready', exact: true }).waitFor();
    await run(page, moves);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

const drag = async (page, source, point) => {
  const from = await source.boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 3 });
  await page.mouse.move(point.x, point.y, { steps: 8 });
  return async () => { await page.mouse.up(); };
};
const column = (page, name) => page.getByRole('region', { name, exact: true });

try {
  await scenario({ backlog: [card(1, 'backlog'), card(2, 'backlog')], ready: [card(4, 'ready')] }, async (page, moves) => {
    const ready = column(page, 'Ready'), backlog = column(page, 'Backlog');
    const lastCard = await backlog.locator('.board-card').last().boundingBox();
    const box = await backlog.boundingBox();
    // AC-2: the drop area of a column shorter than its neighbours reaches the bottom of the page.
    const shortReady = await ready.boundingBox();
    assert(shortReady.y + shortReady.height >= H - 1, `a coluna curta deve ir até o fim da página (${shortReady.y + shortReady.height})`);
    const point = { x: box.x + box.width / 2, y: (lastCard.y + lastCard.height + H) / 2 };
    assert(point.y > lastCard.y + lastCard.height + 20 && point.y < H, 'o ponto de soltar fica abaixo do último card, dentro da janela');
    const release = await drag(page, ready.locator('.board-card').first(), point);
    // AC-3 / AC-4: highlight over the whole target area while hovering below the last card; forbidden columns dimmed over their full height.
    await page.waitForFunction(() => document.querySelector('[aria-label="Backlog"]')?.className.includes('board-drop-over'));
    // AC-3: the box that is highlighted is the whole drop area: from the column top down to the bottom of the page, past the last card, and it is the only one highlighted.
    const highlighted = await backlog.boundingBox();
    assert(highlighted.y + highlighted.height >= H - 1, `a coluna destacada deve ir até o fim da página (${highlighted.y + highlighted.height})`);
    assert(highlighted.y + highlighted.height >= lastCard.y + lastCard.height + 20, 'a caixa destacada passa do último card');
    assert(point.y >= highlighted.y && point.y <= highlighted.y + highlighted.height, 'o ponto sob o mouse está dentro da caixa destacada');
    assert.equal(await page.locator('.board-drop-over').count(), 1, 'só a coluna alvo é destacada');
    const emptyReview = await column(page, 'In Review').boundingBox();
    assert(emptyReview.y + emptyReview.height >= H - 1, 'uma coluna vazia também vai até o fim da página');
    const inProgress = await column(page, 'In Progress').boundingBox();
    assert(inProgress.y + inProgress.height >= H - 1, 'a coluna esmaecida deve cobrir a altura toda');
    assert((await column(page, 'In Progress').getAttribute('class')).includes('board-drop-no'));
    await release();
    await page.waitForTimeout(300);
    assert.deepEqual(moves, ['Backlog'], 'AC-1: soltar abaixo do último card de uma coluna curta move o card');
  });
  await scenario({ backlog: [], ready: [card(4, 'ready'), card(5, 'ready')] }, async (page, moves) => {
    const backlog = column(page, 'Backlog'); const box = await backlog.boundingBox();
    assert(box.y + box.height >= H - 1, `a coluna vazia deve ir até o fim da página (${box.y + box.height})`);
    const release = await drag(page, column(page, 'Ready').locator('.board-card').first(), { x: box.x + box.width / 2, y: H - 50 });
    await page.waitForFunction(() => document.querySelector('[aria-label="Backlog"]')?.className.includes('board-drop-over'));
    const highlighted = await backlog.boundingBox();
    assert(highlighted.y + highlighted.height >= H - 1, `a coluna vazia destacada deve ir até o fim da página (${highlighted.y + highlighted.height})`);
    assert(H - 50 <= highlighted.y + highlighted.height, 'o ponto perto do fim da página está dentro da caixa destacada');
    await release();
    await page.waitForTimeout(300);
    assert.deepEqual(moves, ['Backlog'], 'AC-1: soltar numa coluna vazia move o card');
  });
  await scenario({ backlog: [card(1, 'backlog')], ready: [card(4, 'ready')] }, async (page, moves) => {
    const inProgress = column(page, 'In Progress'); const box = await inProgress.boundingBox();
    const release = await drag(page, column(page, 'Ready').locator('.board-card').first(), { x: box.x + box.width / 2, y: H - 50 });
    await release();
    await page.waitForTimeout(300);
    assert.deepEqual(moves, [], 'AC-4: coluna que não aceita recusa o soltar');
  });
  console.log('board-drop-height: ok');
} finally { await browser.close(); server.closeAllConnections(); await new Promise(done => server.close(done)); }
