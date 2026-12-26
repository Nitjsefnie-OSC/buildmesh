import { useCallback, useRef, useState, useEffect, type RefObject } from 'react';
import { listMeshes, listNodes, listCircuitRuns, listProviders, isAuthError, isUnavailableError, type AgentNode, type Mesh, type NodeCircuitRun, type Provider } from '../../api';
import { useScreenCache } from '../../screenCache';
import { lifecycleNodePatch } from '../../../lib/status';
import { useVisibilityPolling } from '../../useVisibilityPolling';
import { useWsEvents } from '../../useWsEvents';

export type StaleReason = 'unread' | 'unreachable';

export function useNodeListSnapshot({ mountedRef, clearSentMarker, onOffline, onReachable, onAuthFailed }: {
  mountedRef: RefObject<boolean>;
  clearSentMarker: (nodeId: number) => void;
  onOffline: () => void;
  onReachable: () => void;
  onAuthFailed: () => void;
}) {
  const cache = useScreenCache();
  const [cached] = useState(() => cache?.get('list'));
  const [meshes, setMeshes] = useState<Mesh[] | null>(cached?.meshes ?? null);
  const [nodes, setNodes] = useState<AgentNode[] | null>(cached?.nodes ?? null);
  // False until a read started by this visit lands. Cached rows are fine to
  // look at and open, but a request on one may already have been answered or
  // replaced, so the quick replies wait for this.
  const [live, setLive] = useState(false);
  const hasSnapshot = useRef(cached !== undefined);
  // Circuit Runs by implementation node id (issue #2314). Secondary data: it
  // never gates or discards the node list it decorates.
  const [circuitRuns, setCircuitRuns] = useState<Map<number, NodeCircuitRun>>(cached?.circuitRuns ?? new Map());
  const [providers, setProviders] = useState<Provider[]>(cached?.providers ?? []);
  /**
   * The desktop answered but could not read its own state (issue #2330).
   *
   * The list below is the last successful read, not a live one. Showing that
   * as a plain list would be a lie, and replacing it with an empty list would
   * be a worse one — so the data stays and this notice says why it may be
   * stale. `unreachable` is the same promise for a request that got no answer;
   * the offline overlay is only for a phone that has no list to show.
   */
  const [staleNotice, setStaleNotice] = useState<StaleReason | null>(null);
  // Reads are ordered by when they started. One commits unless a read that
  // started later already has, so a steady stream of events cannot keep a slow
  // link from ever committing.
  const readsStarted = useRef(0);
  const newestSettled = useRef(0);
  // Lifecycle patches that landed while a read was in flight. The read may
  // predate them, so they are replayed over it.
  const patches = useRef<{ after: number; apply: (node: AgentNode) => AgentNode }[]>([]);

  useEffect(() => {
    if (meshes && nodes) cache?.set('list', { meshes, nodes, circuitRuns, providers });
  }, [cache, meshes, nodes, circuitRuns, providers]);

  const refresh = useCallback(
    async (isLatest: () => boolean, signal?: AbortSignal) => {
      const revision = ++readsStarted.current;
      const superseded = () => !isLatest() || !mountedRef.current || revision < newestSettled.current;
      try {
        // A circuit read that fails (a desktop mid-restart, an older build)
        // must not take the node list down with it: `null` keeps the last
        // lines on screen instead of reporting the desktop offline.
        // `signal` is the polling hook's dispose signal (issue #1576): it
        // cancels these requests when the screen unmounts mid-flight.
        const [m, n, runs] = await Promise.all([
          listMeshes(signal),
          listNodes(signal),
          listCircuitRuns(signal).catch(() => null),
        ]);
        // `isLatest()` is the sequence-token check from `useVisibilityPolling`:
        // if a newer refresh started while this fetch was in flight, drop
        // our setState so the hung-fetch-during-mobile-suspend case doesn't
        // clobber fresh data. `mountedRef` is the unmount check.
        if (superseded()) return;
        newestSettled.current = revision;
        setMeshes(m);
        patches.current = patches.current.filter((patch) => patch.after >= revision);
        setNodes(n.map((node) => patches.current.reduce((row, patch) => patch.apply(row), node)));
        hasSnapshot.current = true;
        setLive(true);
        if (runs !== null) setCircuitRuns(new Map(runs.map((run) => [run.node_id, run])));
        // The read succeeded, so the snapshot is live again — the stale notice
        // has done its job (issue #2330).
        setStaleNotice(null);
        // Issue #2330: a `503` (the desktop is up but could not read
        // authoritative state) is not a verdict about the workspace, so the
        // list is left untouched — but the desktop has demonstrably answered
        // again, so any stale offline overlay must clear. Convergence is the
        // second half of the contract: keep the last-known data through the
        // failure, then reconcile as soon as a read succeeds.
        onReachable();
      } catch (e) {
        if (superseded()) return;
        newestSettled.current = revision;
        // A 401 means the token was revoked/expired — bounce to Connect
        // instead of claiming the desktop is offline.
        if (isAuthError(e)) {
          onAuthFailed();
        } else if (isUnavailableError(e)) {
          // Issue #2330: the desktop *answered* — it just could not read
          // authoritative state. That is not "can't reach the desktop", and
          // the full-screen offline overlay would be a false claim that also
          // hides the data we deliberately kept. Show a notice that says the
          // snapshot may be stale, and leave the list on screen.
          setStaleNotice('unread');
        } else if (hasSnapshot.current) {
          setStaleNotice('unreachable');
        } else {
          onOffline();
        }
      }
    },
    [mountedRef, onOffline, onAuthFailed, onReachable],
  );

  // 5s poll is the WS-fallback safety net — `useWsEvents` below drives
  // instant refreshes while the socket is up; the poll catches the gap
  // between WS drops and reconnects (and the case where WS is up but the
  // server has state we haven't heard an event for). The lifecycle /
  // visibility gating lives in `useVisibilityPolling` (issue #1261)
  // so any other mobile screen can reuse it without copy-pasting the
  // 30-line timer dance that used to live inline here.
  useVisibilityPolling(refresh, 5000);

  // One event-driven read at a time, plus one more for whatever arrived while
  // it ran: a burst costs two reads instead of three requests per event.
  const eventRead = useRef<'idle' | 'reading' | 'again'>('idle');
  const refreshForEvent = useCallback(async () => {
    if (eventRead.current !== 'idle') {
      eventRead.current = 'again';
      return;
    }
    do {
      eventRead.current = 'reading';
      await refresh(() => true);
    } while ((eventRead.current as string) === 'again' && mountedRef.current);
    eventRead.current = 'idle';
  }, [refresh, mountedRef]);

  // Live attention + lifecycle events via /ws/events. An `agent-lifecycle`
  // event patches the affected node optimistically from the event body
  // (issue #1364) — instant status flip without waiting on the network —
  // and every event still triggers a refetch so the list reconciles with
  // /api/nodes (the source of truth after a reconnect or a lagged
  // broadcast). WS drop falls back to polling silently.
  //
  // WS events are inherently "latest" (they ARE the most recent server
  // state), so we wrap `refresh` to feed it an `isLatest` that always
  // returns true. The polling hook's sequence-token check still applies to
  // its own ticks; this wrapper just keeps the WS path from passing
  // `undefined` as `isLatest`.
  useWsEvents((msg) => {
    if (msg.type === "agent-lifecycle" && mountedRef.current) {
      const apply = (node: AgentNode) =>
        node.id === msg.session_id ? { ...node, ...lifecycleNodePatch(msg) } : node;
      patches.current.push({ after: readsStarted.current, apply });
      setNodes((prev) => (prev ? prev.map(apply) : prev));
      // Triage deck (issue #1377): remember what the node is waiting on
      // while it's awaiting input, forget it the moment it isn't.
      if (msg.status !== "awaiting_input") clearSentMarker(msg.session_id);
    }
    if (msg.type === "attention-cleared" && mountedRef.current) {
      clearSentMarker(msg.session_id);
    }
    void refreshForEvent();
  }, onAuthFailed);

  // Lazy-load the provider list; fallback gives the user something to tap
  // even if the request 401s or the server hasn't woken up yet.
  useEffect(() => {
    listProviders()
      .then((p) => {
        if (mountedRef.current && p.length > 0) setProviders(p);
      })
      .catch((e) => {
        if (!mountedRef.current) return;
        if (isAuthError(e)) onAuthFailed();
      });
  }, [mountedRef, onAuthFailed]);


  return { meshes, nodes, circuitRuns, providers, setProviders, live, staleNotice, setStaleNotice, refresh };
}
