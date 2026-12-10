import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/test-deploy.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** Runs the script with a recording `docker` and a `curl` that always answers 200: nothing reaches a real container. */
function deploy(args: string[], environment: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'test-deploy-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin'), log = join(directory, 'docker.log'), checkout = join(directory, 'checkout');
  mkdirSync(bin); mkdirSync(checkout);
  writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$DOCKER_LOG"\n[[ "$*" == *"config --images"* ]] && echo fabrica-dev:stub\nexit 0\n');
  writeFileSync(join(bin, 'curl'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CURL_LOG"\necho 200\n');
  chmodSync(join(bin, 'docker'), 0o755); chmodSync(join(bin, 'curl'), 0o755);
  const run = spawnSync('bash', [script, checkout, ...args], { encoding: 'utf8', env: { ...process.env, ...environment, PATH: `${bin}${delimiter}${process.env.PATH}`, DOCKER_LOG: log, CURL_LOG: join(directory, 'curl.log') } });
  const read = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  return { status: run.status, docker: read(log), curl: read(join(directory, 'curl.log')), stdout: run.stdout };
}

describe('scripts/test-deploy.sh', () => {
  it('AC-1: with the default target it publishes to fabrica-test-dist and restarts only `fabrica` on port 4320', () => {
    const result = deploy([]);
    expect(result.status).toBe(0);
    expect(result.docker).toContain('-v fabrica-test-dist:/out');
    expect(result.docker).toContain('exec fabrica fabrica --restart');
    expect(result.docker).not.toContain('homolog');
    expect(result.curl).toContain('http://127.0.0.1:4320/');
    expect(result.stdout).toContain('publicado em fabrica-test-dist');
  });

  it('AC-2: with the homologation target it publishes to its own dist volume and restarts only its controller on port 4330', () => {
    const result = deploy(['--homolog']);
    expect(result.status).toBe(0);
    expect(result.docker).toContain('-v fabrica-homolog-dist:/out');
    expect(result.docker).toContain('exec fabrica-homolog fabrica --restart');
    expect(result.docker).not.toContain('fabrica-test-dist');
    expect(result.docker).not.toMatch(/exec fabrica fabrica/);
    expect(result.curl).toContain('http://127.0.0.1:4330/');
  });

  it('AC-2: the container, volume and port can be given one by one', () => {
    const result = deploy([], { FABRICA_CONTAINER: 'outra', FABRICA_DIST_VOLUME: 'outra-dist', FACTORY_PORT: '4399' });
    expect(result.docker).toContain('-v outra-dist:/out');
    expect(result.docker).toContain('exec outra fabrica --restart');
    expect(result.curl).toContain('http://127.0.0.1:4399/');
  });

  it('AC-2: --no-restart publishes without touching any controller', () => {
    const result = deploy(['--homolog', '--no-restart']);
    expect(result.status).toBe(0);
    expect(result.docker).toContain('-v fabrica-homolog-dist:/out');
    expect(result.docker).not.toContain('exec ');
    expect(result.curl).toBe('');
  });
});
