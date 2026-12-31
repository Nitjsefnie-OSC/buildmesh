import type { NodeRevertActions } from '../../hooks/useNodeRevert';
import { revertNote } from '../../lib/nodeRevert';
import { useUIStore } from '../../stores/uiStore';
import { draftNote } from '../Relay/relayActions';

const BUTTON = 'inline-flex min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded-md border border-border-subtle px-2 text-micro transition-colors';
const AVAILABLE = 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary';

export function RevertedBar({ nodeId, actions }: { nodeId: number; actions: NodeRevertActions }) {
  const { last, blocked } = actions;
  if (last === null) return null;
  const { path, place, revert } = last;
  const restored = revert.files.find((file) => file.path !== path)?.path;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-bg-surface px-3 py-1.5 text-micro text-text-secondary">
      <p role="status" data-testid="reverted-bar" className="min-w-0 flex-1 basis-64 break-words">
        Reverted <span className="font-mono text-text-primary">{path}</span>{place && `, ${place}`}
        {restored && <> and restored <span className="font-mono text-text-primary">{restored}</span></>}.
        {revert.was_committed && ' It was committed, so the revert is now an uncommitted edit.'}
      </p>
      <button
        type="button"
        aria-disabled={blocked !== null}
        title={blocked ?? 'Put back exactly what the revert removed'}
        onClick={() => { if (blocked === null) void actions.undo(); }}
        className={`${BUTTON} ${blocked === null ? AVAILABLE : 'cursor-default text-text-muted'}`}
      >
        Undo
      </button>
      <button
        type="button"
        title="Write a note to the agent in Relay. You can edit it before you send it."
        onClick={() => {
          draftNote(nodeId, revertNote(path, place));
          const ui = useUIStore.getState();
          if (ui.diffShell === 'relay') ui.closeDiff();
        }}
        className={`${BUTTON} ${AVAILABLE}`}
      >
        Tell the agent
      </button>
      <button type="button" aria-label="Dismiss" title="Dismiss" onClick={actions.dismiss} className={`${BUTTON} ${AVAILABLE}`}>
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
