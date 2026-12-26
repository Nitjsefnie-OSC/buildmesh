import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { formatError } from './errorUtils';
import { structuralEqual } from './structuralEqual';
import { isDocumentHidden, onNextDocumentVisible } from './documentVisibility';

export interface ProbeLoadContext {
  meshId: number | null;
  meshPath?: string | null;
  activePath?: string | null;
  nodeId?: number | null;
  fallbackName?: string;
  filter?: 'open' | 'closed';
  force?: boolean;
}

export type ProbeLoader<T> = (context: ProbeLoadContext, signal: AbortSignal) => Promise<T>;

export interface ProbeResourceState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  attempted: boolean;
  refreshing: boolean;
  /** `data` was remembered from an earlier visit and no read has confirmed it yet. */
  stale: boolean;
}

/**
 * One owner per scoped read. A new request aborts the old request; only the
 * newest live request may publish data, errors or completion. Reloads retain
 * this subject's data; changing subject creates an empty resource. A committed
 * mutation aborts older reads before updating data. IPC need not support abort:
 * the identity check still rejects its late completion, including rejection.
 */
export interface ProbeResourceOptions {
  pollIntervalMs?: number;
  refreshToken?: string;
  discardOnError?: boolean;
  /**
   * Start from this subject's last rows when the view is opened again, marked
   * `stale` until a read confirms them. Ignored with `discardOnError`: that
   * option exists because old data there must not be believed.
   */
  remember?: boolean;
}

/** Last data per loader and subject key, newest last. Memory only, bounded. */
const remembered = new Map<unknown, Map<string, unknown>>();
const MAX_REMEMBERED_PER_LOADER = 8;

function rememberSubject(loader: unknown, key: string, data: unknown) {
  const subjects = remembered.get(loader) ?? new Map<string, unknown>();
  remembered.set(loader, subjects);
  subjects.delete(key);
  if (data === null) return;
  subjects.set(key, data);
  for (const oldest of subjects.keys()) {
    if (subjects.size <= MAX_REMEMBERED_PER_LOADER) break;
    subjects.delete(oldest);
  }
}

export function resetRememberedProbeDataForTests() {
  remembered.clear();
}

export function createProbeResource<T>(loader: ProbeLoader<T>, context: ProbeLoadContext, options: ProbeResourceOptions & { key?: string } = {}) {
  const { pollIntervalMs, discardOnError = false } = options;
  const memoryKey = options.remember && !discardOnError ? options.key : undefined;
  const seed = memoryKey === undefined ? null : (remembered.get(loader)?.get(memoryKey) as T | undefined) ?? null;
  let state: ProbeResourceState<T> = {
    data: seed, loading: true, error: null, attempted: false, refreshing: false, stale: seed !== null,
  };
  let active = false;
  let request: AbortController | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  let resumeVisible: (() => void) | null = null;
  const clearVisibilityResume = () => {
    resumeVisible?.();
    resumeVisible = null;
  };
  const armVisibilityResume = () => {
    if (resumeVisible) return;
    resumeVisible = onNextDocumentVisible(() => {
      resumeVisible = null;
      void resource.reload();
    });
  };
  const publish = (next: Partial<ProbeResourceState<T>>) => {
    const changed = Object.entries(next).some(
      ([key, value]) => !Object.is((state as unknown as Record<string, unknown>)[key], value),
    );
    if (!changed) return;
    state = { ...state, ...next };
    if (memoryKey !== undefined && 'data' in next) rememberSubject(loader, memoryKey, state.data);
    for (const listener of listeners) listener();
  };
  const resource = {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate() { active = true; },
    dispose() {
      active = false;
      request?.abort();
      clearTimeout(pollTimer);
      clearVisibilityResume();
    },
    isActive: () => active,
    async reload(options: { force?: boolean; manual?: boolean } = {}) {
      if (!active) return false;
      if (!options.manual && isDocumentHidden()) {
        armVisibilityResume();
        return false;
      }
      clearVisibilityResume();
      clearTimeout(pollTimer);
      request?.abort();
      const owner = new AbortController();
      request = owner;
      const current = () => active && request === owner && !owner.signal.aborted;
      if (state.data === null || state.stale || options.manual) {
        publish({ loading: true, error: null, refreshing: state.refreshing || !!options.manual });
      }
      const errorAtEntry = state.error;
      try {
        const data = await loader({ ...context, force: options.force ?? context.force }, owner.signal);
        if (!current()) return false;
        // A view may have reported an action failure after this read began.
        // Reload clears previous errors at entry; completion must retain newer ones.
        const kept = state.data !== null && structuralEqual(state.data, data) ? state.data : data;
        publish({
          data: kept,
          stale: false,
          loading: false,
          attempted: true,
          refreshing: false,
          error: state.error === errorAtEntry ? null : state.error,
        });
        return true;
      } catch (cause) {
        if (!current()) return false;
        publish({
          ...(discardOnError ? { data: null } : {}),
          error: formatError(cause), loading: false, attempted: true, refreshing: false,
        });
        return false;
      } finally {
        if (current() && pollIntervalMs !== undefined) {
          if (isDocumentHidden()) {
            armVisibilityResume();
          } else {
            pollTimer = setTimeout(() => void resource.reload(), pollIntervalMs);
          }
        }
      }
    },
    invalidate() {
      if (!active) return;
      request?.abort();
      publish({ attempted: false, loading: true });
    },
    mutate(update: (data: T) => T) {
      if (!active || state.data === null) return;
      request?.abort();
      publish({ data: update(state.data), loading: false, refreshing: false });
      // Remembered rows still need the read this write just cancelled.
      if (state.stale) void resource.reload();
    },
    reportError(error: string | null) {
      if (active) publish({ error });
    },
  };
  return resource;
}

export type ProbeResource<T> = ReturnType<typeof createProbeResource<T>>;

/** The key names the read's subject, including any server-side filter. */
export function useProbeResource<T>(loader: ProbeLoader<T>, context: ProbeLoadContext, key: string, options: ProbeResourceOptions = {}) {
  const { pollIntervalMs, refreshToken, discardOnError, remember } = options;
  // The key is deliberately explicit: labels/fallbacks may change while an
  // editing session is open without authorizing another read over its draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- context is captured only when its scoped key changes.
  const resource = useMemo(() => createProbeResource(loader, context, { pollIntervalMs, discardOnError, remember, key }), [loader, key, pollIntervalMs, discardOnError, remember]);
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  useEffect(() => {
    resource.activate();
    void resource.reload();
    return () => resource.dispose();
  }, [resource, refreshToken]);
  return { ...resource, state };
}
