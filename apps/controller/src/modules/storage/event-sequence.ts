import type Database from 'better-sqlite3';

/** The next `events.seq`: after the highest event and after any number AUTOINCREMENT already handed out, so a deleted tail never reuses a cursor. */
export function nextEventSeq(db: Database.Database): number {
  return db.prepare<[], { seq: number }>(`SELECT max(coalesce((SELECT max(seq) FROM events),0),coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0))+1 AS seq`).get()!.seq;
}
