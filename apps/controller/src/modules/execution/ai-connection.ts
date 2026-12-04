import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AiConnectionState, AiLoginProvider } from '#contracts';

/** Which AI account is connected and how. `provider` is `null` for a record from before the provider was stored. */
export type AiConnectionRecord = AiConnectionState;

/** Whether an AI account was connected through the panel. It outlives the process: restarts and updates of the container keep it. */
export interface AiConnection {
  connected(): boolean;
  /** The connected account (the last one recorded), or `null` when none. */
  current(): AiConnectionRecord | null;
  /** Records a finished `omp login` (`subscription`, the default) or a stored API key. Throws when the record cannot be written. */
  save(method?: AiConnectionRecord['method'], provider?: AiLoginProvider): void;
}

/** Volatile record, for a controller that runs outside the image. */
export function createMemoryAiConnection(): AiConnection {
  let record: AiConnectionRecord | null = null;
  return {
    connected: () => record !== null,
    current: () => record,
    save: (method = 'subscription', provider) => { record = { method, provider: provider ?? null }; },
  };
}

const isProvider = (value: unknown): value is AiLoginProvider => value === 'claude' || value === 'chatgpt';

/** One small file in the controller state directory (the volume of the image), replaced atomically. */
export function createFileAiConnection(path: string): AiConnection {
  const current = (): AiConnectionRecord | null => {
    try {
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof value !== 'object' || value === null || typeof (value as { connected_at?: unknown }).connected_at !== 'string') return null;
      const { method, provider } = value as { method?: unknown; provider?: unknown };
      // A record from before the method was stored came from `omp login`: the only way in at the time.
      return { method: method === 'api_key' ? 'api_key' : 'subscription', provider: isProvider(provider) ? provider : null };
    } catch { return null; }
  };
  return {
    connected: () => current() !== null,
    current,
    save(method = 'subscription', provider) {
      mkdirSync(dirname(path), { recursive: true });
      const staging = `${path}.tmp`;
      writeFileSync(staging, JSON.stringify({ connected_at: new Date().toISOString(), method, ...(provider ? { provider } : {}) }), { mode: 0o600 });
      renameSync(staging, path);
    },
  };
}
