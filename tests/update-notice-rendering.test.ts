import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { UpdateNotice } from '../apps/web/src/features/updates/UpdateNotice.js';

it('shows both host commands and that projects, logins and history are preserved', () => {
  const html = renderToStaticMarkup(createElement(UpdateNotice, { notice: { available: true, current_version: '0.1.0', latest_version: '0.2.0', commands: ['docker compose pull', 'docker compose up -d'] } }));
  expect(html).toContain('docker compose pull\ndocker compose up -d');
  expect(html).toContain('0.2.0');
  expect(html).toMatch(/projetos, logins e histórico são preservados/);
});
