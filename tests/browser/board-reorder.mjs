import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

// Real mouse drags on the Quadro: a card dropped at a position, inside its column or between Backlog and Ready, changes place at once and the command carries the position.
const root = resolve(import.meta.dirname, '../..');
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, 'dist/web', req.url === '/' ? 'index.html' : `.${req.url.split('?')[0]}`);
    if (!path.startsWith(resolve(root, 'dist/web') + '/')) throw new Error('path');
    res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[extname(path)] ?? 'application/octet-stream');
    res.end(await readFile(path));
  } catch { res.statusCode = 404; res.end(); }
});
await new Promise(done => server.listen(4312, '127.0.0.1', done));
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
  const errors = []; const commands = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()); const reply = (json, status = 200) => route.fulfill({ status, json });
    if (route.request().resourceType() === 'eventsource') return route.fulfill({ contentType: 'text/event-stream', body: ': controlled\n\n' });
    if (url.pathname.endsWith('/session')) return reply({ csrf_token: 'c'.repeat(43), instance_id: id(99) });
    if (url.pathname.endsWith('/settings')) return reply(settings);
    if (url.pathname.endsWith('/first-use')) return reply({ step: null, github_linked: true, ai_connected: true });
    if (url.pathname === '/api/v1/projects') return reply({ items: [{ id: pid, name: 'Projeto' }], has_more: false, next_cursor: null, event_cursor: '1' });
    if (url.pathname.endsWith('/board')) return reply(board(columns));
    if (url.pathname.endsWith('/status') || url.pathname.endsWith('/reorder')) {
      commands.push({ command: url.pathname.split('/').pop(), issue: url.pathname.split('/').at(-2), ...JSON.parse(route.request().postData()) });
      // The answer comes late: the card must already be in its new place meanwhile.
      return setTimeout(() => reply({ operation_id: id(7), result: 'moved' }), 1500);
    }
    return reply({ items: [], has_more: false, next_cursor: null, event_cursor: '1' });
  });
  try {
    await page.goto(`http://127.0.0.1:4312/#principal/quadro?projectId=${pid}`);
    await page.getByRole('region', { name: 'Ready', exact: true }).waitFor();
    await run(page, commands);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

const column = (page, name) => page.getByRole('region', { name, exact: true });
const titles = (page, name) => column(page, name).locator('.board-card-title').allTextContents();
/** Drags `source` and releases it at the horizontal middle of `target`'s column, `y` pixels from the top of the card `above` (a locator) plus its half height: right below it. */
async function dragBelow(page, source, columnName, above) {
  const from = await source.boundingBox();
  const target = await column(page, columnName).boundingBox();
  const ref = above ? await above.boundingBox() : null;
  const y = ref ? ref.y + ref.height * 0.75 : target.y + 5;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 3 });
  await page.mouse.move(target.x + target.width / 2, y, { steps: 10 });
  await page.mouse.up();
}

try {
  await scenario({ ready: [card(4, 'ready'), card(5, 'ready'), card(6, 'ready')] }, async (page, commands) => {
    const ready = column(page, 'Ready');
    // AC-1/AC-6: the last card dropped right below the first one goes to position 2, at once, and the command is a reorder.
    await dragBelow(page, ready.locator('.board-card').nth(2), 'Ready', ready.locator('.board-card').nth(0));
    await page.waitForTimeout(300);
    assert.deepEqual(await titles(page, 'Ready'), ['Card 4', 'Card 6', 'Card 5'], 'o card muda de lugar na hora, antes da resposta');
    assert.deepEqual(commands, [{ command: 'reorder', issue: 'I_6', column: 'Ready', position: 2, issue_version: 'a'.repeat(64) }]);
    assert((await ready.locator('.board-card').nth(1).textContent()).includes('Conferindo no GitHub…'));
    // The mocked Quadro has not changed, so the card came back when the answer arrived; dropped above the first card, it goes to the top of the column.
    await page.waitForTimeout(1500);
    await dragBelow(page, ready.locator('.board-card').nth(2), 'Ready', null);
    await page.waitForTimeout(300);
    assert.deepEqual(await titles(page, 'Ready'), ['Card 6', 'Card 4', 'Card 5']);
    assert.equal(commands[1].position, 1);
  });
  await scenario({ backlog: [card(1, 'backlog'), card(2, 'backlog')], ready: [card(4, 'ready'), card(5, 'ready')] }, async (page, commands) => {
    // AC-5: between the columns the drop carries the position too.
    await dragBelow(page, column(page, 'Backlog').locator('.board-card').first(), 'Ready', column(page, 'Ready').locator('.board-card').nth(0));
    await page.waitForTimeout(300);
    assert.deepEqual(await titles(page, 'Ready'), ['Card 4', 'Card 1', 'Card 5']);
    assert.deepEqual(await titles(page, 'Backlog'), ['Card 2']);
    assert.deepEqual(commands.map(({ command, issue, to, position }) => ({ command, issue, to, position })), [{ command: 'status', issue: 'I_1', to: 'Ready', position: 2 }]);
  });
  console.log('board-reorder: ok');
} finally { await browser.close(); server.closeAllConnections(); await new Promise(done => server.close(done)); }
