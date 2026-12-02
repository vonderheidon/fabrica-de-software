import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';

// Smoke da imagem `runtime` com o compose.yaml real. Requer Docker; não chama provedores nem o Maestri:
// a âncora usa valores fictícios e o controlador sobe com o contexto padrão do Linux. O `omp` do volume é trocado por um
// simulador: ele só atende a página de launch no loopback do contêiner (como o servidor de callback do OMP) até receber uma linha no stdin.
// Requer as portas 54545 e 1455 livres no computador (são publicadas pelo compose.yaml).
const root = fileURLToPath(new URL('../', import.meta.url));
const project = 'fabrica-smoke';
const name = 'fabrica';
const projetos = new URL('../projetos/', import.meta.url);

function docker(args, { allowFailure = false, input } = {}) {
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8', input, env: { ...process.env, FACTORY_PORT: String(port) } });
  if (result.status !== 0 && !allowFailure) throw new Error(`docker ${args.join(' ')} falhou: ${(result.stderr || result.stdout).slice(-600)}`);
  return result;
}
const compose = (...args) => docker(['compose', '-p', project, ...args]);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const reservation = createServer();
await new Promise((done) => reservation.listen(0, '127.0.0.1', done));
const port = reservation.address().port;
await new Promise((done) => reservation.close(done));
const origin = `http://127.0.0.1:${port}`;

assert.notEqual(docker(['inspect', name], { allowFailure: true }).status, 0, `já existe um contêiner "${name}"; remova-o antes do smoke`);
const hadProjetos = existsSync(projetos);

async function health(deadlineMs = 30_000) {
  const deadline = Date.now() + deadlineMs;
  let last;
  while (Date.now() < deadline) {
    try { const response = await fetch(origin + '/api/v1/health', { signal: AbortSignal.timeout(2000) }); await response.arrayBuffer(); if (response.status === 200) return; last = response.status; }
    catch (error) { last = error.cause?.code ?? error.name; }
    await sleep(500);
  }
  throw new Error(`o painel não respondeu em ${origin}: ${last}`);
}
function startFabrica() {
  docker(['exec', '-d', '-e', 'MAESTRI_HOST=host.docker.internal:4000', '-e', 'MAESTRI_TOKEN=smoke-token-not-real',
    '-e', 'MAESTRI_TERMINAL_ID=3f1c2b4a-0d5e-4f6a-9b7c-8d9e0f1a2b3c', '-e', 'MAESTRI_WORKSPACE_ID=9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    name, 'bash', '-c', 'exec fabrica > /tmp/fabrica.log 2>&1']);
}
async function openSession() {
  const headers = { origin, 'content-type': 'application/json', 'x-factory-client': 'web' };
  const session = await fetch(origin + '/api/v1/session', { method: 'POST', headers, body: '{}' });
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  return { cookie, csrf: (await session.json()).csrf_token };
}
async function installationId() {
  const { cookie } = await openSession();
  const settings = await fetch(origin + '/api/v1/settings', { headers: { cookie } });
  assert.equal(settings.status, 200);
  return (await settings.json()).settings.installation_id;
}

const fakeOmp = `#!/usr/bin/env node
const [command, provider] = process.argv.slice(2);
if (command === '--version') { console.log('omp/0.0.0-smoke'); process.exit(0); }
if (command !== 'login') process.exit(0);
const port = { anthropic: 54545, 'openai-codex': 1455 }[provider];
require('node:http').createServer((_request, response) => response.end('smoke-launch')).listen(port, '127.0.0.1');
process.stdin.once('data', () => process.exit(0));
`;
// O que um navegador do computador veria: a página de launch pela porta publicada, ou nada.
const relayAnswer = (hostPort) => fetch(`http://127.0.0.1:${hostPort}/launch`, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
  .then(async (response) => `${response.status}:${await response.text()}`, () => 'sem resposta');
async function waitFor(check, what, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  let last;
  while (Date.now() < deadline) { last = await check(); if (last.done) return last.value; await sleep(300); }
  throw new Error(`tempo esgotado: ${what} (${JSON.stringify(last?.value)})`);
}
/** Login da IA pela API do controlador com o OMP simulado: o relay só responde enquanto o login roda. */
async function relayOnlyDuringLogin() {
  const { cookie, csrf } = await openSession();
  const headers = { origin, cookie, 'content-type': 'application/json', 'x-factory-client': 'web', 'x-csrf-token': csrf };
  const api = async (method, path, body) => {
    const response = await fetch(origin + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal(await relayAnswer(54545), 'sem resposta', 'o relay do Claude respondeu sem login');
  assert.equal(await relayAnswer(1455), 'sem resposta', 'o relay do ChatGPT respondeu sem login');

  const started = await api('POST', '/api/v1/ai-login', { provider: 'claude' });
  assert.equal(started.status, 200);
  assert.equal(started.body.state, 'running');
  assert.equal(started.body.relay_active, true);
  assert.equal(started.body.launch_url, 'http://localhost:54545/launch');
  await waitFor(async () => { const value = await relayAnswer(54545); return { done: value === '200:smoke-launch', value }; }, 'o relay do Claude responder');
  assert.equal(await relayAnswer(1455), 'sem resposta', 'o relay do ChatGPT respondeu durante o login do Claude');

  assert.equal((await api('POST', '/api/v1/ai-login/paste', { text: 'http://localhost:54545/callback?code=smoke&state=smoke' })).status, 200);
  await waitFor(async () => { const value = (await api('GET', '/api/v1/ai-login')).body; return { done: value.state === 'succeeded', value }; }, 'o login terminar');
  await waitFor(async () => { const value = await relayAnswer(54545); return { done: value === 'sem resposta', value }; }, 'o relay do Claude desligar');
}

try {
  compose('up', '-d', '--build');
  const exec = (command) => docker(['exec', name, 'bash', '-c', command]).stdout.trim();
  // O OMP do volume vira o simulador antes de o `fabrica` copiar o da imagem (ele nunca sobrescreve um existente).
  docker(['exec', '-i', name, 'bash', '-c', 'mkdir -p /data/omp/bin && cat > /data/omp/bin/omp && chmod 755 /data/omp/bin/omp'], { input: fakeOmp });

  // Imagem: tini como init, usuário não root com home gravável, utilitários e comando no PATH.
  assert.match(exec('cat /proc/1/comm'), /^(tini|docker-init)$/);
  assert.notEqual(exec('id -u'), '0');
  exec('touch "$HOME/.smoke" && rm "$HOME/.smoke"');
  exec('command -v fabrica bash curl jq tini');
  assert.equal(exec('stat -c %U /data'), exec('id -un'));

  // Fora da âncora o comando recusa e diz o que fazer.
  const refused = docker(['exec', name, 'fabrica'], { allowFailure: true });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Terminal-âncora/);

  startFabrica();
  await health();
  assert.notEqual(exec('pgrep -f dist/apps/controller | head -1'), '1');
  const before = await installationId();
  assert.match(before, /^[0-9a-f-]{36}$/);
  // O Host `localhost` não é aceito.
  const localhost = await fetch(`http://localhost:${port}/api/v1/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.status, () => 'sem resposta');
  assert.ok(localhost === 403 || localhost === 'sem resposta', `localhost respondeu ${localhost}`);

  // Só o loopback do computador publica a porta.
  const external = Object.values(networkInterfaces()).flat().filter((entry) => entry && entry.family === 'IPv4' && !entry.internal);
  for (const entry of external) {
    const outcome = await fetch(`http://${entry.address}:${port}/api/v1/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.status, () => 'sem resposta');
    assert.equal(outcome, 'sem resposta', `a porta respondeu em ${entry.address}`);
  }

  await relayOnlyDuringLogin();

  // Recriar o contêiner preserva o banco (volume em /data).
  compose('down');
  assert.notEqual(docker(['inspect', name], { allowFailure: true }).status, 0);
  compose('up', '-d');
  startFabrica();
  await health();
  assert.equal(await installationId(), before);
  console.log(JSON.stringify({ smoke: 'container', port, external_interfaces_checked: external.length, installation_preserved: true, relay_only_during_login: true }));
} finally {
  compose('down', '-v', '--remove-orphans');
  if (!hadProjetos) rmSync(projetos, { recursive: true, force: true });
}
