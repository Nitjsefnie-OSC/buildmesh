import type { ComponentType } from 'react';
import { lazyComponent, preloadable } from './preload';
import type { ProbeLoader } from './probeResource';

/** Keep the chunk import, component and read together in one registry entry. */
export function probeTabAdapter<T>(importTab: () => Promise<{
  Component: ComponentType;
  load: ProbeLoader<T>;
}>, sharedRead?: ProbeLoader<T>) {
  // Cache the import for both React.lazy and test preloading. A rejected import
  // is retryable rather than permanently poisoning future preloads/reads.
  let loaded: Awaited<ReturnType<typeof importTab>> | undefined;
  const importOnce = preloadable(async () => (loaded = await importTab()));
  const { Component, preload: preloadComponent } = lazyComponent(
    async () => ({ default: (await importOnce()).Component }),
  );
  const preload = async () => {
    await preloadComponent();
    return importOnce();
  };
  return {
    Component,
    preload,
    load: ((context, signal) => {
      if (loaded) return loaded.load(context, signal);
      if (sharedRead) return sharedRead(context, signal);
      return preload().then(tab => {
        signal.throwIfAborted();
        return tab.load(context, signal);
      });
    }) satisfies ProbeLoader<T>,
  };
}
