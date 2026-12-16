import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONTROLLER_EVENT_TYPES } from '#contracts';

const directory = new URL('./', import.meta.url);
const sources = readdirSync(directory).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).map(name => ({ name, text: readFileSync(new URL(name, directory), 'utf8') }));
/** The event types written as a literal: through the recording helpers, or straight in the `INSERT INTO events` of a module. */
const recordedLiterals = (): Map<string, string> => {
  const found = new Map<string, string>();
  const helper = /\b(?:attemptEvent|effectEvent|creationEvent|event)\(\s*(?:db|store)?,?\s*[\w.]+,\s*(?:[\w.]+,\s*)?'([a-z][\w.-]*)'/g;
  const sql = /INSERT INTO events\([^)]*\)\s*VALUES[^']*?'((?:[a-z_-]+\.)+[a-z_-]+|[a-z]+-[a-z-]+)'/g;
  for (const { name, text } of sources) {
    for (const match of text.matchAll(helper)) found.set(match[1]!, name);
    for (const match of text.matchAll(sql)) found.set(match[1]!, name);
  }
  return found;
};

describe('the catalog of event types', () => {
  it('AC-6: every event type a module records as a literal is in the catalog, so it has a text or is technical', () => {
    const found = recordedLiterals();
    expect(found.size).toBeGreaterThan(30);
    const missing = [...found].filter(([type]) => !CONTROLLER_EVENT_TYPES.includes(type)).map(([type, file]) => `${type} (${file})`);
    expect(missing).toEqual([]);
  });
});
