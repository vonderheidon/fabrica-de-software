import { readdir, readFile } from 'node:fs/promises';

/** A live (non-zombie) Linux process, read from /proc. */
export interface ProcessEntry { pid: number; group: number; session: number }

/** `pid (comm) S ppid pgrp session ...`: comm may hold spaces and parentheses, so parse after the last `)`. */
function parseStat(pid: number, stat: string): ProcessEntry | null {
  const [state, , group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // A zombie is only an exit status waiting for its parent: it no longer runs anything.
  if (!state || state === 'Z' || state === 'X') return null;
  const entry = { pid, group: Number(group), session: Number(session) };
  return Number.isSafeInteger(entry.group) && Number.isSafeInteger(entry.session) ? entry : null;
}

/** The live process `pid`, or null when it is gone or already a zombie. */
export async function readProcess(pid: number): Promise<ProcessEntry | null> {
  try { return parseStat(pid, await readFile(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
}

/** Every live process of the container whose /proc entry this user can read. Rejects when /proc is unavailable. */
export async function listProcesses(): Promise<ProcessEntry[]> {
  const entries = await readdir('/proc');
  const read = await Promise.all(entries.filter(name => /^[1-9][0-9]*$/.test(name)).map(name => readProcess(Number(name))));
  return read.filter((entry): entry is ProcessEntry => entry !== null);
}

/** Live processes whose environment carries `MAESTRI_TERMINAL_ID=<terminalId>`: what Maestri gives every process of a terminal. */
export async function terminalProcesses(terminalId: string): Promise<ProcessEntry[]> {
  const wanted = terminalId.toLowerCase();
  const owned = await Promise.all((await listProcesses()).map(async entry => {
    try {
      const environment = (await readFile(`/proc/${entry.pid}/environ`, 'utf8')).split('\0');
      const value = environment.find(item => item.startsWith('MAESTRI_TERMINAL_ID='))?.slice('MAESTRI_TERMINAL_ID='.length);
      return value?.toLowerCase() === wanted ? entry : null;
    } catch { return null; }
  }));
  return owned.filter((entry): entry is ProcessEntry => entry !== null);
}
