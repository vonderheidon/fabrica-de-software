import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfiguration } from '../apps/controller/src/config.js';

describe('startup configuration', () => {
  it('resolves portable defaults against the installation root', () => {
    const root = resolve('.tmp/installation');
    expect(loadConfiguration({}, root)).toEqual({ host: '127.0.0.1', port: 4310, browserOrigin: 'http://127.0.0.1:4310', dataDirectory: resolve(root, 'var/factory'),
      projectsDirectory: '/projetos', projectsHostPath: null, containerName: 'fabrica', logLevel: 'info' });
    expect(loadConfiguration({ FACTORY_BIND_HOST: '0.0.0.0', FACTORY_PORT: '4311' }, root)).toMatchObject({ host: '0.0.0.0', browserOrigin: 'http://127.0.0.1:4311' });
  });
  it('keeps the loopback origin for every accepted bind host', () => {
    for (const host of ['127.0.0.1', '0.0.0.0']) expect(loadConfiguration({ FACTORY_BIND_HOST: host, FACTORY_PORT: '4312', FACTORY_BROWSER_ORIGIN: 'http://127.0.0.1:4312' }, resolve('.')).browserOrigin).toBe('http://127.0.0.1:4312');
  });
  it('places the state in FACTORY_STATE_DIR only when it is an absolute POSIX path', () => {
    expect(loadConfiguration({ FACTORY_STATE_DIR: '/data' }, resolve('.')).dataDirectory).toBe('/data');
    for (const value of ['', 'data', '/', '/data/', '/a/../b', 'C:\\data', '/a\\b']) expect(() => loadConfiguration({ FACTORY_STATE_DIR: value }, resolve('.'))).toThrow(ConfigurationError);
  });
  it.each(['', '  ', '\u0000', '../outside', 'C:/outside'])('ignores the retired data directory override %s', value => {
    const root = resolve('.tmp/installation');
    expect(loadConfiguration({ FACTORY_DATA_DIR: value }, root).dataDirectory).toBe(resolve(root, 'var/factory'));
  });
  it('fixes the Pasta dos projetos at /projetos and takes its host path and container name from the compose', () => {
    const root = resolve('.');
    expect(loadConfiguration({ FACTORY_PROJECTS_HOST_PATH: 'C:\\Users\\aluno\\fabrica\\projetos', FACTORY_CONTAINER_NAME: 'fabrica-2' }, root))
      .toMatchObject({ projectsDirectory: '/projetos', projectsHostPath: 'C:\\Users\\aluno\\fabrica\\projetos', containerName: 'fabrica-2' });
    expect(loadConfiguration({ FACTORY_PROJECTS_HOST_PATH: '' }, root).projectsHostPath).toBeNull();
    // Compose joins the Windows ${PWD} with "/projetos": the path is shown with Windows separators only.
    expect(loadConfiguration({ FACTORY_PROJECTS_HOST_PATH: 'C:\\Users\\aluno\\fabrica-aluno/projetos' }, root).projectsHostPath).toBe('C:\\Users\\aluno\\fabrica-aluno\\projetos');
    expect(loadConfiguration({ FACTORY_PROJECTS_HOST_PATH: '/home/aluno/fabrica/projetos' }, root).projectsHostPath).toBe('/home/aluno/fabrica/projetos');
    for (const environment of [{ FACTORY_CONTAINER_NAME: 'a b' }, { FACTORY_CONTAINER_NAME: '/fabrica' }, { FACTORY_PROJECTS_HOST_PATH: '  ' }, { FACTORY_PROJECTS_HOST_PATH: 'a\u0000b' }]) {
      expect(() => loadConfiguration(environment, root)).toThrow(ConfigurationError);
    }
  });
  it.each([
    { FACTORY_BIND_HOST: '::1' }, { FACTORY_BIND_HOST: 'localhost' }, { FACTORY_BIND_HOST: 'example.com' },
    { FACTORY_PORT: '0' }, { FACTORY_PORT: '65536' }, { FACTORY_PORT: '123abc' },
    { FACTORY_LOG_LEVEL: 'arbitrary' }, { NODE_ENV: 'arbitrary' },
    { FACTORY_BROWSER_ORIGIN: 'http://attacker.example' }, { FACTORY_BROWSER_ORIGIN: 'http://localhost:4310' }, { FACTORY_BROWSER_ORIGIN: 'http://[::1]:4310' }, { FACTORY_BROWSER_ORIGIN: 'http://127.0.0.1:4310/' },
  ])('rejects invalid startup values without revealing them', (environment) => {
    expect(() => loadConfiguration(environment, resolve('.'))).toThrow(ConfigurationError);
  });
});
