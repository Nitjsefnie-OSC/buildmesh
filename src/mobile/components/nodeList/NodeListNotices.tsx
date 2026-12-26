
import { createPortal } from 'react-dom';
import { CloseIcon } from '../../icons';
import type { AgentNode } from '../../api';
import type { StaleReason } from './useNodeListSnapshot';

export function NodeListNotices({ toastStack, staleNotice, setStaleNotice, error, setError, committed, setCommitted, onOpenNode }: {
  toastStack?: HTMLElement | null;
  staleNotice: StaleReason | null; setStaleNotice: (value: StaleReason | null) => void; error: string | null; setError: (value: string | null) => void;
  committed: AgentNode | null; setCommitted: (node: AgentNode | null) => void; onOpenNode: (node: AgentNode) => void;
}) {
  const notices = <>
      {staleNotice && (
        <div className="toast" data-testid="stale-notice">
          <span style={{ flex: 1 }}>
            {staleNotice === 'unreachable'
              ? "Can't reach the desktop app. Showing the last known list."
              : 'The desktop could not read its current state. Showing the last known list.'}
          </span>
          <button
            onClick={() => setStaleNotice(null)}
            aria-label="Dismiss"
            className="toast-dismiss"
          >
            <CloseIcon size={18} />
          </button>
        </div>
      )}

      {error && (
        <div className="toast error" data-testid="create-error">
          <span style={{ flex: 1 }}>{error}</span>
          {/* The node exists but is not running: give the user a way through
              to it that does not depend on the toast still being there. */}
          {committed && (
            <button className="btn-ghost" onClick={() => onOpenNode(committed)}>
              Open
            </button>
          )}
          <button
            onClick={() => {
              setError(null);
              setCommitted(null);
            }}
            aria-label="Dismiss"
            className="toast-dismiss"
          >
            <CloseIcon size={18} />
          </button>
        </div>
      )}

  </>;
  return toastStack ? createPortal(notices, toastStack) : notices;
}
