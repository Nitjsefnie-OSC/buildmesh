import { useId, useState } from 'react';
import { sendReview, sendReviewWhenReady } from '../../hooks/useDiffReview';
import { useDiffComments } from '../../hooks/useDiffComments';
import { useDiffCommentStore } from '../../stores/diffCommentStore';
import { formatError } from '../../lib/errorUtils';
import type { DiffComment } from '../../types/generated/DiffComment';
import { Modal } from '../shared/Modal';
import { COMMENT_BUTTON, commentState } from './DiffComments';
import { useReviewNode } from './useLineComments';

const DIALOG_BUTTON = 'px-3 py-1.5 text-micro rounded-md border transition-colors';
const SECONDARY = `${DIALOG_BUTTON} border-border-strong text-text-secondary hover:bg-bg-card-hover hover:text-text-primary`;
const PRIMARY = `${DIALOG_BUTTON} border-transparent bg-accent-cyan/80 font-medium text-on-accent-cyan hover:bg-accent-cyan active:bg-accent-blue disabled:bg-bg-card-hover disabled:text-text-muted`;

const countOf = (count: number, kind = '') => `${count} ${kind}${count === 1 ? 'comment' : 'comments'}`;

export function DiffReviewBar({
  nodeId,
  rootPath,
  withCount = false,
  onOpenFile,
}: {
  nodeId: number | null;
  rootPath: string;
  withCount?: boolean;
  onOpenFile: (path: string) => void;
}) {
  const node = useReviewNode(nodeId);
  const { comments, error } = useDiffComments(node?.nodeId ?? null, rootPath);
  const waiting = useDiffCommentStore((state) => (nodeId === null ? undefined : state.waiting[nodeId]));
  const [open, setOpen] = useState(false);

  const drafts = comments.filter((comment) => comment.state === 'draft');
  const sent = comments.filter((comment) => comment.state === 'sent');
  const hasReview = drafts.length > 0 || sent.length > 0 || waiting !== undefined;
  const unread = withCount ? error : null;
  if (node === null || !(hasReview || unread)) return null;

  return (
    <div data-testid="diff-review-bar" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-bg-surface px-3 py-1.5 text-micro text-text-secondary">
      {withCount && drafts.length > 0 && <span>{countOf(drafts.length, 'draft ')}</span>}
      {waiting && <span role="status">The review waits for the agent</span>}
      {unread && <p role="alert" className="text-status-error [overflow-wrap:anywhere]">The comments could not be loaded: {formatError(unread)}</p>}
      {hasReview && (
        <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} className={COMMENT_BUTTON}>
          {drafts.length > 0 && !waiting ? 'Send review…' : 'Show review…'}
        </button>
      )}
      {open && (
        <DiffReviewDialog
          node={node}
          rootPath={rootPath}
          drafts={drafts}
          sent={sent}
          onClose={() => setOpen(false)}
          onOpenFile={(path) => {
            setOpen(false);
            onOpenFile(path);
          }}
        />
      )}
    </div>
  );
}

function CommentLinks({ comments, turnEnded, onOpenFile }: {
  comments: DiffComment[];
  turnEnded: boolean;
  onOpenFile: (path: string) => void;
}) {
  return (
    <ul className="space-y-2">
      {comments.map((comment) => (
        <li key={comment.id}>
          <button
            type="button"
            onClick={() => onOpenFile(comment.path)}
            className="w-full rounded-md border border-border-subtle bg-bg-card px-3 py-2 text-left text-micro text-text-secondary transition-colors hover:bg-bg-card-hover"
          >
            <span className="block break-all font-mono text-text-primary">{comment.path}</span>
            <span className="block">{comment.location} · {commentState(comment, turnEnded)}</span>
            <span className="mt-1 line-clamp-3 whitespace-pre-wrap text-label text-text-primary [overflow-wrap:anywhere]">{comment.body}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function DiffReviewDialog({ node, rootPath, drafts, sent, onClose, onOpenFile }: {
  node: NonNullable<ReturnType<typeof useReviewNode>>;
  rootPath: string;
  drafts: DiffComment[];
  sent: DiffComment[];
  onClose: () => void;
  onOpenFile: (path: string) => void;
}) {
  const { nodeId, name, blocked } = node;
  const titleId = useId();
  const noteId = useId();
  const note = useDiffCommentStore((state) => state.notes[nodeId] ?? '');
  const waiting = useDiffCommentStore((state) => state.waiting[nodeId]);
  const setNote = useDiffCommentStore((state) => state.setNote);
  const setWaiting = useDiffCommentStore((state) => state.setWaiting);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const ids = drafts.map((comment) => comment.id);

  const send = async () => {
    setSending(true);
    setRefusal(null);
    const answer = await sendReview(nodeId, rootPath, ids);
    setSending(false);
    if (answer === null) onClose();
    else setRefusal(answer);
  };

  return (
    <Modal onClose={onClose} labelledBy={titleId} maxWidth="max-w-lg">
      <h2 id={titleId} className="mb-3 break-words text-meta font-semibold text-text-primary">Review of {name}</h2>
      <div className="mb-4 max-h-[50vh] space-y-3 overflow-y-auto overflow-x-hidden">
        {drafts.length > 0 && <>
          <h3 className="text-micro font-medium text-text-secondary">{countOf(drafts.length, 'draft ')}</h3>
          <CommentLinks comments={drafts} turnEnded={blocked === null} onOpenFile={onOpenFile} />
        </>}
        {sent.length > 0 && <>
          <h3 className="text-micro font-medium text-text-secondary">Sent and not resolved</h3>
          <CommentLinks comments={sent} turnEnded={blocked === null} onOpenFile={onOpenFile} />
        </>}
      </div>
      {drafts.length > 0 && <>
        <label htmlFor={noteId} className="mb-1 block text-micro text-text-secondary">Note to the agent (optional)</label>
        <textarea
          id={noteId}
          value={note}
          rows={2}
          readOnly={sending || waiting !== undefined}
          onChange={(event) => setNote(nodeId, event.target.value)}
          className="mb-3 w-full resize-y rounded-md border border-border-default bg-bg-input px-2 py-1.5 text-label text-text-primary outline-none focus:border-border-active"
        />
      </>}
      {refusal !== null && <p role="alert" className="mb-3 text-micro text-status-error [overflow-wrap:anywhere]">{refusal}</p>}
      {(drafts.length > 0 || waiting) && blocked !== null && (
        <p role="status" className="mb-3 text-micro text-text-secondary">
          {waiting
            ? `${countOf(waiting.ids.length)} will be sent when the agent is next ready. Closing Buildmesh ends the wait, and the comments stay drafts.`
            : blocked}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className={SECONDARY}>Close</button>
        {waiting && <button type="button" onClick={() => setWaiting(nodeId, null)} className={SECONDARY}>Cancel sending</button>}
        {drafts.length > 0 && !waiting && (blocked === null ? (
          <button type="button" disabled={sending} onClick={() => void send()} className={PRIMARY}>
            {sending ? 'Sending…' : 'Send review'}
          </button>
        ) : (
          <button type="button" onClick={() => sendReviewWhenReady(nodeId, rootPath, ids)} className={PRIMARY}>
            Send when it is next ready
          </button>
        ))}
      </div>
    </Modal>
  );
}
