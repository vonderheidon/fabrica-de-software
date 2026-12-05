import { expect, it } from 'vitest';
import { hostLocation } from './host-location.js';

const linux = { container_path: '/projetos', host_path: '/home/ana/projetos' };
const windows = { container_path: '/projetos', host_path: 'C:\\Users\\ana\\projetos' };

it('shows a folder of the Pasta dos projetos where it lives on the computer', () => {
  expect(hostLocation('/projetos/app', linux)).toBe('/home/ana/projetos/app');
  expect(hostLocation('/projetos/app', windows)).toBe('C:\\Users\\ana\\projetos\\app');
});
it('keeps the container path outside the folder, without a host path or before the folder loads', () => {
  expect(hostLocation('/data/projects/app', linux)).toBe('/data/projects/app');
  expect(hostLocation('/projetos-outra/app', linux)).toBe('/projetos-outra/app');
  expect(hostLocation('/projetos/app', { container_path: '/projetos', host_path: null })).toBe('/projetos/app');
  expect(hostLocation('/projetos/app', null)).toBe('/projetos/app');
});
