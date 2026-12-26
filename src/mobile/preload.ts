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
