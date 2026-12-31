import { useState } from 'react';
import { formatError } from '../lib/errorUtils';
import { getMidTurnNodes } from '../lib/exitGuard';
import { hunkPlace } from '../lib/nodeRevert';
import { undoNodeRevert, revertNodeChange, type DiffHunk } from '../lib/tauri/git';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useNodeRevertStore, type ShownRevert } from '../stores/nodeRevertStore';
import { useToastStore } from '../stores/toastStore';
import { invalidateWorktreeChanges } from './invalidateWorktreeChanges';

export interface NodeRevertActions {
  blocked: string | null;
  last: ShownRevert | null;
  revert: (path: string, contentId: string, hunk: DiffHunk | null) => Promise<void>;
  undo: () => Promise<void>;
  dismiss: () => void;
}

export function useNodeRevert(nodeId: number | null, rootPath: string): NodeRevertActions | null {
  const midTurn = useAgentNodeStore((s) => {
    const node = nodeId === null ? undefined : s.nodesById[nodeId];
    return node !== undefined && getMidTurnNodes([node]).length > 0;
  });
  const last = useNodeRevertStore((s) => (nodeId === null ? null : s.last[nodeId] ?? null));
  const [busy, setBusy] = useState(false);

  if (nodeId === null) return null;

  const run = async (failure: string, change: () => Promise<void>) => {
    setBusy(true);
    try {
      await change();
    } catch (e) {
      useToastStore.getState().addToast('Review', `${failure}: ${formatError(e)}`, 'error');
    } finally {
      setBusy(false);
      invalidateWorktreeChanges(rootPath);
    }
  };

  const blocked = busy
    ? 'Another revert is running'
    : midTurn ? 'Available when the agent has finished its turn' : null;

  return {
    blocked,
    last,
    revert: (path, contentId, hunk) => run(`Revert failed for ${path}`, async () => {
      const range = hunk && {
        old_start: hunk.old_start,
        old_lines: hunk.old_lines,
        new_start: hunk.new_start,
        new_lines: hunk.new_lines,
      };
      const revert = await revertNodeChange(nodeId, path, contentId, range);
      useNodeRevertStore.getState().show(nodeId, { path, place: hunk && hunkPlace(hunk), revert });
    }),
    undo: async () => {
      if (last === null) return;
      await run(`Undo failed for ${last.path}`, async () => {
        await undoNodeRevert(nodeId, last.revert.files);
        useNodeRevertStore.getState().clear(nodeId, last);
      });
    },
    dismiss: () => {
      if (last !== null) useNodeRevertStore.getState().clear(nodeId, last);
    },
  };
}
