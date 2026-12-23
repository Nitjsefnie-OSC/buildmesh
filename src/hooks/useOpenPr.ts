import { useEffect } from 'react';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { isDocumentHidden, onDocumentVisible } from '../lib/documentVisibility';
import { hasNoGitHubRemote } from '../lib/githubRemote';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import {
  getOpenPrForNode,
  getOpenPrRemoteStateForNode,
  type OpenPr,
  type OpenPrLookup,
} from '../lib/tauri';

const NORMAL_REFETCH_INTERVAL_MS = 60_000;
const PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS = 24 * 60 * 60_000;
const REMOTE_REPROBE_INTERVAL_MS = 60_000;

const prClient = createDualKeyCache<number, OpenPrLookup>({
  fetcher: getOpenPrForNode,
  name: 'useOpenPr',
  refetchIntervalFor: (_lastReadMs, lookup) =>
    hasNoGitHubRemote(lookup?.remote_state)
      ? PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS
      : NORMAL_REFETCH_INTERVAL_MS,
});

export function useOpenPr(nodeId: number, gitPath: string | null): {
  pr: OpenPr | null;
  loading: boolean;
  refresh: () => void;
} {
  const { data, loading, refresh } = usePathInvalidatedQuery(
    prClient,
    nodeId,
    gitPath,
  );
  const remoteState = data?.remote_state;

  useEffect(() => {
    if (!hasNoGitHubRemote(remoteState)) return;
    let cancelled = false;
    const probe = () => {
      if (cancelled || isDocumentHidden()) return;
      getOpenPrRemoteStateForNode(nodeId)
        .then((state) => {
          if (!cancelled && state === 'github') refresh();
        })
        .catch(() => undefined);
    };
    const timer = setInterval(probe, REMOTE_REPROBE_INTERVAL_MS);
    const resumeVisible = onDocumentVisible(probe);
    return () => {
      cancelled = true;
      clearInterval(timer);
      resumeVisible();
    };
  }, [nodeId, remoteState, refresh]);

  return { pr: data?.pr ?? null, loading, refresh };
}

export function refreshOpenPrByPath(gitPath: string): void {
  prClient.notifyByPath(gitPath);
}

export function invalidateOpenPrForNode(nodeId: number, gitPath: string): void {
  prClient.invalidate(nodeId);
  prClient.notifyByPath(gitPath);
}
