import { formatError } from '../lib/errorUtils';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { listDiffComments } from '../lib/tauri/git';
import { useToastStore } from '../stores/toastStore';
import type { DiffComment } from '../types/generated/DiffComment';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';

export const diffCommentsClient = createDualKeyCache<number, DiffComment[]>({
  fetcher: listDiffComments,
  name: 'diffComments',
  minRefetchIntervalMs: 2_000,
});

const NO_COMMENTS: DiffComment[] = [];

export function useDiffComments(nodeId: number | null, rootPath: string): { comments: DiffComment[]; error: Error | null } {
  const { data, error } = usePathInvalidatedQuery(diffCommentsClient, nodeId, rootPath);
  return { comments: Array.isArray(data) ? data : NO_COMMENTS, error };
}

export function invalidateDiffComments(nodeId: number, rootPath: string): void {
  diffCommentsClient.invalidate(nodeId);
  diffCommentsClient.notifyByPath(rootPath);
}

export async function changeDiffComment(
  nodeId: number,
  rootPath: string,
  failure: string,
  change: () => Promise<void>,
): Promise<boolean> {
  try {
    await change();
    return true;
  } catch (e) {
    useToastStore.getState().addToast('Review', `${failure}: ${formatError(e)}`, 'error');
    return false;
  } finally {
    invalidateDiffComments(nodeId, rootPath);
  }
}
