import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Explicit opt-in: these proofs bind ephemeral loopback ports (real HTTP) or spawn the shipped shell command.
export default defineConfig({
  resolve: {
    alias: { '#contracts': fileURLToPath(new URL('../packages/contracts/src/index.ts', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/*-http.proof.ts', 'tests/integration/*-command.proof.ts'],
    testTimeout: 10_000,
  },
});
