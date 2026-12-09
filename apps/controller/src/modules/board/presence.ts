export type PresenceView = 'board' | 'main' | 'other';
export interface PresenceAnnouncement { view: PresenceView; projectId: string | null; visible: boolean }

/** A stream renews every 60 s by reconnecting; the old one stays counted for this long so the renewal does not read as a closed screen. */
export const PRESENCE_GRACE_MS = 10_000;

/** The visible event streams, as the Board counts them. Memory only: after a restart the tabs reconnect and announce themselves again. */
export function createPresence(now: () => number, graceMs = PRESENCE_GRACE_MS) {
  const streams = new Set<{ announcement: PresenceAnnouncement; closedAtMs: number | null }>();
  function counted(): PresenceAnnouncement[] {
    const t = now();
    for (const stream of streams) if (stream.closedAtMs !== null && t - stream.closedAtMs > graceMs) streams.delete(stream);
    return [...streams].filter(stream => stream.announcement.visible).map(stream => stream.announcement);
  }
  return {
    /** Registers an open stream; `close` starts its grace period. */
    open(announcement: PresenceAnnouncement): { close(): void } {
      const stream = { announcement, closedAtMs: null as number | null };
      streams.add(stream);
      return { close() { stream.closedAtMs ??= now(); } };
    },
    /** Streams that are open (or recently closed) and visible, one entry per stream. */
    visible: counted,
    visibleCount: (): number => counted().length,
  };
}
export type Presence = ReturnType<typeof createPresence>;
