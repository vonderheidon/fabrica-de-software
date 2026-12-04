import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Whether an AI account was connected through the panel. It outlives the process: restarts and updates of the container keep it. */
export interface AiConnection {
  connected(): boolean;
  /** Records a finished `omp login` (`subscription`, the default) or a stored API key. Throws when the record cannot be written. */
  save(method?: 'subscription' | 'api_key'): void;
}

/** Volatile record, for a controller that runs outside the image. */
export function createMemoryAiConnection(): AiConnection {
  let connected = false;
  return { connected: () => connected, save: () => { connected = true; } };
}

/** One small file in the controller state directory (the volume of the image), replaced atomically. */
export function createFileAiConnection(path: string): AiConnection {
  return {
    connected() {
      try {
        const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
        return typeof value === 'object' && value !== null && typeof (value as { connected_at?: unknown }).connected_at === 'string';
      } catch { return false; }
    },
    save(method = 'subscription') {
      mkdirSync(dirname(path), { recursive: true });
      const staging = `${path}.tmp`;
      writeFileSync(staging, JSON.stringify({ connected_at: new Date().toISOString(), method }), { mode: 0o600 });
      renameSync(staging, path);
    },
  };
}
