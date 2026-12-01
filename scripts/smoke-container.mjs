import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';

// Smoke da imagem `runtime` com o compose.yaml real. Requer Docker; não chama provedores nem o Maestri:
// a âncora usa valores fictícios e o controlador sobe com o contexto padrão do Linux.
const root = fileURLToPath(new URL('../', import.meta.url));
const project = 'fabrica-smoke';
const name = 'fabrica';
const projetos = new URL('../projetos/', import.meta.url);

function docker(args, { allowFailure = false } = {}) {
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8', env: { ...process.env, FACTORY_PORT: String(port) } });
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
async function installationId() {
  const headers = { origin, 'content-type': 'application/json', 'x-factory-client': 'web' };
  const session = await fetch(origin + '/api/v1/session', { method: 'POST', headers, body: '{}' });
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const settings = await fetch(origin + '/api/v1/settings', { headers: { cookie } });
  assert.equal(settings.status, 200);
  return (await settings.json()).settings.installation_id;
}

try {
  compose('up', '-d', '--build');
  const exec = (command) => docker(['exec', name, 'bash', '-c', command]).stdout.trim();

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

  // Recriar o contêiner preserva o banco (volume em /data).
  compose('down');
  assert.notEqual(docker(['inspect', name], { allowFailure: true }).status, 0);
  compose('up', '-d');
  startFabrica();
  await health();
  assert.equal(await installationId(), before);
  console.log(JSON.stringify({ smoke: 'container', port, external_interfaces_checked: external.length, installation_preserved: true }));
} finally {
  compose('down', '-v', '--remove-orphans');
  if (!hadProjetos) rmSync(projetos, { recursive: true, force: true });
}
