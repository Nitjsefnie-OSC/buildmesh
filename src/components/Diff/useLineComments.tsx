import { useMemo, useState, type ReactNode } from 'react';
import { invalidateDiffComments, useDiffComments } from '../../hooks/useDiffComments';
import { findShown, rangeBetween, reviewBlocked, type CommentRange } from '../../lib/diffComments';
import { formatError } from '../../lib/errorUtils';
import { parseExitHarnessId } from '../../lib/exitGuard';
import { addDiffComment } from '../../lib/tauri/git';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { openCommentKey, useDiffCommentStore } from '../../stores/diffCommentStore';
import type { DiffComment } from '../../types/generated/DiffComment';
import type { FileDiff } from '../../types/generated/FileDiff';
import { COMMENT_BUTTON, CommentQuote, DiffCommentCard, NewCommentCard } from './DiffComments';
import type { LineComments } from './useHunkComments';

const RELOCATE = 'These lines have changed. Select them again in the diff.';

export function useReviewNode(nodeId: number | null): { nodeId: number; name: string; blocked: string | null } | null {
  const node = useAgentNodeStore((state) => (nodeId === null ? undefined : state.nodesById[nodeId]));
  if (node === undefined || parseExitHarnessId(node.provider) === 'terminal') return null;
  return { nodeId: node.id, name: node.name, blocked: reviewBlocked(node) };
}

function rangeWords({ side, start, end }: CommentRange): string {
  const lines = start === end ? `line ${start}` : `lines ${start}-${end}`;
  return `${lines} (${side === 'old' ? 'old' : 'new'} version)`;
}

const rangeOf = (comment: DiffComment): CommentRange =>
  ({ side: comment.side, start: comment.start_line, end: comment.end_line, quote: comment.quote });

export function useLineComments(
  node: ReturnType<typeof useReviewNode>,
  rootPath: string,
  path: string,
  files: FileDiff[] | null,
  removedLines: boolean,
): { lines: LineComments | undefined; unplaced: ReactNode } {
  const { comments, error } = useDiffComments(node?.nodeId ?? null, rootPath);
  const key = node ? openCommentKey(node.nodeId, path) : '';
  const open = useDiffCommentStore((state) => state.open[key]);
  const setOpen = useDiffCommentStore((state) => state.setOpen);
  const [showResolved, setShowResolved] = useState(false);

  const file = files?.find((candidate) => candidate.path === path);
  const hunks = file && !file.binary && !file.submodule && file.content_id ? file.hunks : null;
  const placed = useMemo(() => {
    const byLine = new Map<string, DiffComment[]>();
    const lastLines = new Map<number, number>();
    const unplaced: DiffComment[] = [];
    for (const comment of comments) {
      if (comment.path !== path || (comment.state === 'resolved' && !showResolved)) continue;
      const place = hunks && comment.placement === 'found' ? findShown(hunks, rangeOf(comment)) : null;
      if (place === null) {
        unplaced.push(comment);
        continue;
      }
      const at = `${place.hunk}:${place.last}`;
      byLine.set(at, [...byLine.get(at) ?? [], comment]);
      lastLines.set(place.hunk, Math.max(lastLines.get(place.hunk) ?? -1, place.last));
    }
    return { byLine, lastLines, unplaced };
  }, [comments, path, hunks, showResolved]);
  const selected = useMemo(() => (hunks && open ? findShown(hunks, open) : null), [hunks, open]);

  if (node === null) return { lines: undefined, unplaced: null };

  const { nodeId } = node;
  const contentId = file?.content_id;
  const save = async (leave: () => void) => {
    if (!open || !contentId) return;
    try {
      await addDiffComment(nodeId, {
        path, content_id: contentId, side: open.side, start_line: open.start, end_line: open.end, body: open.body,
      });
      setOpen(key, null);
      leave();
    } catch (e) {
      setOpen(key, { ...open, error: formatError(e) });
    } finally {
      invalidateDiffComments(nodeId, rootPath);
    }
  };
  const box = (leave: () => void) => open && (
    <NewCommentCard
      location={rangeWords(open)}
      value={open.body}
      error={open.error}
      blocked={selected === null ? RELOCATE : null}
      onChange={(body) => setOpen(key, { ...open, body })}
      onSave={() => save(leave)}
      onCancel={() => { setOpen(key, null); leave(); }}
      onLeave={leave}
    />
  );
  const card = (comment: DiffComment, quoted: boolean) => (
    <DiffCommentCard
      key={comment.id}
      comment={comment}
      nodeId={nodeId}
      rootPath={rootPath}
      turnEnded={node.blocked === null}
      quoted={quoted}
    />
  );

  const lines: LineComments | undefined = hunks === null ? undefined : {
    path,
    removedLines,
    selected,
    lastHunk: Math.max(selected?.hunk ?? -1, ...placed.lastLines.keys()),
    lastLineIn: (hunk) => Math.max(placed.lastLines.get(hunk) ?? -1, selected?.hunk === hunk ? selected.last : -1),
    open: (hunk, from, to) => setOpen(key, { ...rangeBetween(hunk, from, to), body: open?.body ?? '', error: null }),
    below: (hunk, line, leave) => {
      const here = placed.byLine.get(`${hunk}:${line}`);
      const opened = selected?.hunk === hunk && selected.last === line;
      if (!here && !opened) return null;
      return <>{here?.map((comment) => card(comment, false))}{opened && box(leave)}</>;
    },
  };

  const resolved = comments.filter((comment) => comment.path === path && comment.state === 'resolved').length;
  const lost = open && selected === null && files !== null;
  const unplaced = (error || resolved > 0 || placed.unplaced.length > 0 || lost) ? (
    <section aria-label="Comments on this file" className="border-b border-border-subtle">
      {error && (
        <p role="alert" className="px-3 py-1.5 text-micro text-status-error [overflow-wrap:anywhere]">
          The comments could not be loaded: {formatError(error)}
        </p>
      )}
      {resolved > 0 && (
        <div className="px-3 py-1.5">
          <button type="button" aria-pressed={showResolved} onClick={() => setShowResolved(!showResolved)} className={COMMENT_BUTTON}>
            Show resolved ({resolved})
          </button>
        </div>
      )}
      {placed.unplaced.map((comment) => card(comment, true))}
      {lost && <div className="px-1"><CommentQuote quote={open.quote} />{box(() => {})}</div>}
    </section>
  ) : null;

  return { lines, unplaced };
}
