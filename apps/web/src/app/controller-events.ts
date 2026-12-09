import { Value } from '@sinclair/typebox/value';
import { HttpControllerEventFrame, type HttpEventPage as EventPage } from '#contracts';

export type EventConnectionState = 'connecting' | 'connected' | 'applying' | 'reconnecting' | 'unavailable';
export type ControllerEventNotice = HttpControllerEventFrame & { seq: string };
export type ControllerEventSignal = 'factory-controller-event' | 'factory-controller-resync';
/** EventSource reconnects by itself after the server ends its bounded stream; the indicator changes only if that reconnect stalls. */
const reconnectGraceMs = 10_000;

export interface ControllerStreamMessage {
  data: string;
  lastEventId: string;
}

export interface ControllerEventSource {
  readonly readyState: number;
  setOnOpen(handler: (() => void) | null): void;
  setOnError(handler: (() => void) | null): void;
  addEventListener(type: 'resync' | 'controller-event', listener: (event: ControllerStreamMessage) => void): void;
  close(): void;
}

/** What the controller needs to know about this tab: its screen and whether it is visible. Only visible `board` and `main` screens keep the Board in sync. */
export interface PresenceAnnouncement { view: 'board' | 'main' | 'other'; projectId: string | null; visible: boolean }

export interface ControllerEventObserverDependencies {
  /** The announcement sent with every stream open. */
  presence?(): PresenceAnnouncement;
  readCursor(): Promise<Pick<EventPage, 'event_cursor'>>;
  openSource(url: string): ControllerEventSource;
  dispatch(name: ControllerEventSignal, detail?: ControllerEventNotice): void;
  setTimer(callback: () => void, delayMs: number): number;
  clearTimer(timer: number): void;
  setState(state: EventConnectionState): void;
  closedReadyState: number;
}

export function parseControllerEvent(event: ControllerStreamMessage): ControllerEventNotice | null {
  if (!/^[1-9][0-9]{0,19}$/.test(event.lastEventId)) return null;
  try {
    const payload: unknown = JSON.parse(event.data);
    if (!Value.Check(HttpControllerEventFrame, payload)) return null;
    return { ...payload, seq: event.lastEventId };
  } catch {
    return null;
  }
}

/** Stops the observer; `reconnect` reopens the stream from the last cursor, to announce a changed presence. */
export type ControllerEventObserver = (() => void) & { reconnect(): void };

export function observeControllerEvents(dependencies: ControllerEventObserverDependencies): ControllerEventObserver {
  let active = true;
  let opening = false;
  let resyncing = false;
  let lastSeq = '0';
  let requestRevision = 0;
  let reconnectTimer: number | null = null;
  let graceTimer: number | null = null;
  let reconnectStalled = false;
  let source: ControllerEventSource | null = null;

  function cancelReconnect(): void {
    if (reconnectTimer === null) return;
    dependencies.clearTimer(reconnectTimer);
    reconnectTimer = null;
  }

  function cancelGrace(): void {
    reconnectStalled = false;
    if (graceTimer === null) return;
    dependencies.clearTimer(graceTimer);
    graceTimer = null;
  }

  function scheduleReconnect(delayMs: number, callback: () => void): void {
    cancelReconnect();
    reconnectTimer = dependencies.setTimer(() => {
      reconnectTimer = null;
      callback();
    }, delayMs);
  }

  function onResync(currentSource: ControllerEventSource): void {
    if (!active || resyncing || source !== currentSource) return;
    resyncing = true;
    cancelGrace();
    source = null;
    currentSource.close();
    dependencies.setState('reconnecting');
    dependencies.dispatch('factory-controller-resync');
    scheduleReconnect(250, () => {
      resyncing = false;
      void openFromCurrentCursor();
    });
  }

  function streamUrl(cursor: string): string {
    const params = new URLSearchParams({ cursor });
    const presence = dependencies.presence?.();
    if (presence) {
      params.set('view', presence.view);
      if (presence.projectId) params.set('project_id', presence.projectId);
      params.set('visible', String(presence.visible));
    }
    return `/api/v1/events/stream?${params.toString()}`;
  }

  /** Opens the stream after `cursor`. A new announcement (`announcing`) keeps the views: only the first open of a session refreshes them. */
  function connect(cursor: string, announcing: boolean): void {
    const previousSource = source;
    source = null;
    previousSource?.close();
    const currentSource = dependencies.openSource(streamUrl(cursor));
    source = currentSource;
    if (!announcing) dependencies.setState('connecting');
    // The browser's own reconnects resume after Last-Event-ID (or this cursor), so only the first open refreshes the views;
    // a gap the server cannot replay arrives as a `resync` event.
    let opened = announcing;
    currentSource.setOnOpen(() => {
      if (active && source === currentSource) {
        cancelGrace();
        if (!opened) dependencies.dispatch('factory-controller-resync');
        opened = true;
        dependencies.setState('connected');
      }
    });
    currentSource.setOnError(() => {
      if (!active || source !== currentSource) return;
      if (currentSource.readyState !== dependencies.closedReadyState) {
        if (!reconnectStalled && graceTimer === null) {
          graceTimer = dependencies.setTimer(() => {
            graceTimer = null;
            if (!active || source !== currentSource) return;
            reconnectStalled = true;
            dependencies.setState('unavailable');
          }, reconnectGraceMs);
        }
        return;
      }
      cancelGrace();
      source = null;
      currentSource.close();
      dependencies.setState('unavailable');
      dependencies.dispatch('factory-controller-resync');
      scheduleReconnect(15_000, () => void openFromCurrentCursor());
    });
    currentSource.addEventListener('resync', () => onResync(currentSource));
    currentSource.addEventListener('controller-event', (event) => {
      const notice = parseControllerEvent(event);
      if (!notice || BigInt(notice.seq) <= BigInt(lastSeq) || source !== currentSource || !active) return;
      lastSeq = notice.seq;
      dependencies.dispatch('factory-controller-event', notice);
    });
  }

  async function openFromCurrentCursor(): Promise<void> {
    if (!active || resyncing || opening) return;
    opening = true;
    const revision = ++requestRevision;
    try {
      const page = await dependencies.readCursor();
      if (!active || revision !== requestRevision) return;
      if (!/^(0|[1-9][0-9]{0,19})$/.test(page.event_cursor)) throw new Error('Invalid event cursor');
      lastSeq = page.event_cursor;
      connect(lastSeq, false);
    } catch {
      if (!active || revision !== requestRevision) return;
      dependencies.setState('unavailable');
      scheduleReconnect(15_000, () => void openFromCurrentCursor());
    } finally {
      if (revision === requestRevision) opening = false;
    }
  }

  void openFromCurrentCursor();
  const stop = (): void => {
    active = false;
    requestRevision += 1;
    cancelReconnect();
    cancelGrace();
    const currentSource = source;
    source = null;
    currentSource?.close();
  };
  // Without an open stream (still connecting, or waiting to retry) the next open already carries the current presence.
  return Object.assign(stop, { reconnect: (): void => { if (active && source && !resyncing) connect(lastSeq, true); } });
}
