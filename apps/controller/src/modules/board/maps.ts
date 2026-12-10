import type { BoardMap, MapChildren } from '#contracts';
import { ticketTypeOf } from './flow.js';

const SECTION = /^#{1,6}\s*Decisions so far\s*$/i;
const HEADING = /^#{1,6}\s/;
const LINK_THEN_GIST = /\]\([^)]*\)\s*[:\-–—]?\s*(.*)$/;

/** The one-line gist of each closed ticket, from the map's "Decisions so far" index (`- [title](…/issues/<n>): gist`), by ticket number. */
export function decisionSummaries(body: string): Map<number, string> {
  const summaries = new Map<number, string>();
  let inside = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (SECTION.test(line)) { inside = true; continue; }
    if (inside && HEADING.test(line)) break;
    if (!inside || !/^[-*]\s/.test(line)) continue;
    const number = /\/issues\/(\d+)/.exec(line)?.[1] ?? /#(\d+)/.exec(line)?.[1];
    const gist = LINK_THEN_GIST.exec(line)?.[1]?.trim();
    if (number && gist) summaries.set(Number(number), gist);
  }
  return summaries;
}

/**
 * What the card of a map shows, from its sub-issues: the closed ones are the decisions, the open ones with an open blocker are blocked, and the
 * open ones with no open blocker and no assignee are the frontier. An open ticket someone already took is in the total only.
 */
export function mapOf(body: string, read: MapChildren): BoardMap {
  const summaries = decisionSummaries(body);
  const map: BoardMap = { total: read.children.length, decided: 0, frontier: [], blocked: [], decisions: [], complete: read.complete };
  for (const child of read.children) {
    if (child.state === 'CLOSED') {
      map.decisions.push({ number: child.number, title: child.title, url: child.url, summary: summaries.get(child.number) ?? null });
      map.decided += 1;
      continue;
    }
    const blockedBy = child.blockers.filter(blocker => blocker.state === 'OPEN').map(blocker => blocker.number);
    const ticket = { number: child.number, title: child.title, url: child.url, type: ticketTypeOf(child.labels), blocked_by: blockedBy };
    if (blockedBy.length > 0) map.blocked.push(ticket);
    else if (child.assignees.length === 0) map.frontier.push(ticket);
  }
  return map;
}
