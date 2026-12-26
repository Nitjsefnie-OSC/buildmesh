import { lazy, type ComponentType } from 'react';

type Loader<T> = () => Promise<T>;

/**
 * Share one import between a preload and the `lazy()` that renders it. A
 * failed attempt is forgotten, so a preload lost to a dropped connection does
 * not decide what the tap that needs the screen gets.
 */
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

/**
 * `React.lazy` for a chunk that may already be loaded.
 *
 * A plain promise resolves a tick too late: React shows the Suspense fallback
 * and then keeps it for 300 ms so it does not flicker. A loaded module is
 * therefore handed over synchronously, and the component renders at once.
 */
// The props are the loaded component's own; `lazy` needs `any` to infer them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyComponent<T extends ComponentType<any>>(load: Loader<{ default: T }>) {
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

/** Load the chunks one after another once the page is idle. Returns a cancel. */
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
