import { lazy } from 'react';

type Loader<T> = () => Promise<T>;
type LazyTarget = Awaited<ReturnType<Parameters<typeof lazy>[0]>>['default'];

export function preloadable<T>(load: Loader<T>): Loader<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
}

export function lazyComponent<T extends LazyTarget>(load: Loader<{ default: T }>) {
  let loaded: { default: T } | undefined;
  const preload = preloadable(async () => (loaded = await load()));
  const Component = lazy(() => {
    const ready = loaded;
    if (!ready) return preload();
    return { then: (accept: (value: { default: T }) => void) => accept(ready) } as unknown as Promise<{ default: T }>;
  });
  return { Component, preload };
}

const IDLE_FALLBACK_MS = 300;

function savesData(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

export function preloadWhenIdle(loaders: readonly Loader<unknown>[]): () => void {
  let cancelled = false;
  if (loaders.length === 0 || savesData()) return () => {};
  const run = async () => {
    for (const load of loaders) {
      if (cancelled) return;
      await load().catch(() => undefined);
    }
  };
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(() => void run(), { timeout: 2000 });
    return () => { cancelled = true; window.cancelIdleCallback(handle); };
  }
  const timer = window.setTimeout(() => void run(), IDLE_FALLBACK_MS);
  return () => { cancelled = true; window.clearTimeout(timer); };
}
