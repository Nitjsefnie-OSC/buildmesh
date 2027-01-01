import { useId, useLayoutEffect, useRef, useState } from 'react';
import { changeDiffComment } from '../../hooks/useDiffComments';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { deleteDiffComment, editDiffComment, replyToDiffComment, resolveDiffComment } from '../../lib/tauri/git';
import { useDiffCommentStore } from '../../stores/diffCommentStore';
import type { DiffComment } from '../../types/generated/DiffComment';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';

export const COMMENT_BUTTON = 'inline-flex min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded-md border border-border-subtle px-2 text-micro text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent disabled:hover:text-text-muted';
export const COMMENT_PRIMARY = 'inline-flex min-h-[24px] shrink-0 items-center justify-center rounded-md border border-transparent bg-accent-cyan/80 px-2 text-micro font-medium text-on-accent-cyan transition-colors hover:bg-accent-cyan active:bg-accent-blue disabled:cursor-default disabled:bg-bg-card-hover disabled:text-text-muted';
const CARD = 'mx-1 my-1 min-w-0 rounded-md border border-border-default bg-bg-card px-3 py-2 font-sans text-micro text-text-primary';

export function CommentQuote({ quote }: { quote: string[] }) {
  return (
    <pre className="mb-2 max-h-28 overflow-auto rounded-md bg-bg-overlay px-2 py-1 font-mono text-micro text-text-secondary">
      {quote.join('\n')}
    </pre>
  );
}

export function CommentBox({
  kind,
  label,
  value,
  blocked = null,
  error = null,
  takeFocus = false,
  onChange,
  onSave,
  onCancel,
  onLeave,
}: {
  kind: 'new' | 'edit' | 'reply';
  label: string;
  value: string;
  blocked?: string | null;
  error?: string | null;
  takeFocus?: boolean;
  onChange: (value: string) => void;
  onSave: () => Promise<unknown>;
  onCancel: () => void;
  onLeave: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const [focused, setFocused] = useState(false);
  const [saving, setSaving] = useState(false);
  const empty = value.trim() === '';
  const canSave = !empty && !saving && blocked === null;

  useLayoutEffect(() => {
    if (takeFocus) input.current?.focus();
  }, [takeFocus]);

  useEscapeKey(() => {
    input.current?.blur();
    if (empty) onCancel();
    else onLeave();
  }, focused);

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await onSave();
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <textarea
        ref={input}
        data-comment-box={kind}
        value={value}
        rows={3}
        readOnly={saving}
        aria-label={label}
        aria-describedby={hintId}
        placeholder="Write a comment for the agent"
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void save();
          }
        }}
        className="w-full resize-y rounded-md border border-border-default bg-bg-input px-2 py-1.5 text-label text-text-primary outline-none placeholder:text-text-muted focus:border-border-active"
      />
      {(blocked ?? error) !== null && (
        <p role="alert" className="mt-1 text-status-error [overflow-wrap:anywhere]">{blocked ?? error}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="submit" disabled={!canSave} className={COMMENT_PRIMARY}>{saving ? 'Saving…' : 'Save draft'}</button>
        <button type="button" disabled={saving} onClick={onCancel} className={COMMENT_BUTTON}>Cancel</button>
        <span id={hintId} className="text-text-secondary">Ctrl+Enter or ⌘+Enter saves it</span>
      </div>
    </form>
  );
}

export function NewCommentCard({ location, ...box }: { location: string } & Omit<Parameters<typeof CommentBox>[0], 'kind' | 'label'>) {
  return (
    <div className={CARD}>
      <p className="mb-1.5 text-text-secondary">{location}</p>
      <CommentBox kind="new" label={`Comment on ${location}`} {...box} />
    </div>
  );
}

const STATE_WORDS = { draft: 'Draft', sent: 'Sent', resolved: 'Resolved' } as const;

export function commentState(comment: DiffComment, turnEnded: boolean): string {
  const word = STATE_WORDS[comment.state];
  if (comment.placement === 'unknown') return `${word} · the file could not be read or compared`;
  return comment.state === 'sent' && turnEnded && comment.placement === 'found' ? `${word} · lines unchanged` : word;
}

export function DiffCommentCard({
  comment,
  nodeId,
  rootPath,
  turnEnded,
  quoted = false,
}: {
  comment: DiffComment;
  nodeId: number;
  rootPath: string;
  turnEnded: boolean;
  quoted?: boolean;
}) {
  const action = comment.state === 'draft' ? 'edit' : 'reply';
  const key = String(comment.id);
  const text = useDiffCommentStore((state) => (comment.state === 'resolved' ? undefined : state.texts[key]));
  const setText = useDiffCommentStore((state) => state.setText);
  const dropWaiting = useDiffCommentStore((state) => state.dropWaiting);
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const change = (failure: string, run: () => Promise<void>) => changeDiffComment(nodeId, rootPath, failure, run);
  const close = () => {
    setText(key, null);
    trigger.current?.focus();
  };
  const save = async () => {
    if (text === undefined) return;
    const saved = action === 'edit'
      ? await change('The comment was not changed', () => editDiffComment(comment.id, text))
      : await change('The reply was not saved', () => replyToDiffComment(comment.id, text));
    if (saved) close();
  };

  return (
    <div role="group" aria-label={`Comment on ${comment.location}`} data-testid="diff-comment" data-state={comment.state} className={CARD}>
      <p className="mb-1 flex flex-wrap gap-x-2 text-text-secondary">
        <span>{comment.location}</span>
        <span>{commentState(comment, turnEnded)}</span>
      </p>
      {quoted && <CommentQuote quote={comment.quote} />}
      {(action === 'reply' || text === undefined) && (
        <p className="whitespace-pre-wrap text-label [overflow-wrap:anywhere]">{comment.body}</p>
      )}
      {text !== undefined && (
        <div className="mt-2">
          <CommentBox
            kind={action}
            label={action === 'edit' ? `Edit the comment on ${comment.location}` : `Reply to the comment on ${comment.location}`}
            value={text}
            takeFocus={opened}
            onChange={(value) => setText(key, value)}
            onSave={save}
            onCancel={close}
            onLeave={() => trigger.current?.focus()}
          />
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {comment.state !== 'resolved' && (
          <button
            ref={trigger}
            type="button"
            aria-expanded={text !== undefined}
            onClick={() => {
              setOpened(true);
              setText(key, text ?? (action === 'edit' ? comment.body : ''));
            }}
            className={COMMENT_BUTTON}
          >
            {action === 'edit' ? 'Edit' : 'Reply'}
          </button>
        )}
        {comment.state === 'draft' ? (
          <button type="button" onClick={() => setDeleting(true)} className={COMMENT_BUTTON}>Delete</button>
        ) : (
          <button
            type="button"
            onClick={() => void change('The comment was not changed', () => resolveDiffComment(comment.id, comment.state === 'sent'))}
            className={COMMENT_BUTTON}
          >
            {comment.state === 'sent' ? 'Resolve' : 'Reopen'}
          </button>
        )}
      </div>
      {deleting && (
        <ConfirmDialog
          title="Delete this comment?"
          message="The agent has not seen it. This can't be undone."
          onCancel={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            setText(key, null);
            void change('The comment was not deleted', async () => {
              await deleteDiffComment(comment.id);
              dropWaiting(nodeId, comment.id);
            });
          }}
        />
      )}
    </div>
  );
}
