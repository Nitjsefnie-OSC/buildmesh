import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPosition } from '../../hooks/useAnchoredPosition';
import { useClickOutside } from '../../hooks/useClickOutside';
import { dropdownId } from '../../lib/dropdownId';
import { formatError } from '../../lib/errorUtils';
import { handoverToAgent } from '../../lib/tauri/agent';
import { captureAgentWindow } from '../../lib/tauri/agentWindows';
import { useAgentWindowsStore } from '../../stores/agentWindowsStore';
import type { AgentWindowInfo } from '../../types/generated/AgentWindowInfo';

const REFRESH_MS = 1000;
const HOW_TO_LOOK = 'Your windows are on a hidden desktop. GET the URL in the BUILDMESH_WINDOWS_URL environment variable to list them and get screenshots. Inside WSL, use curl.exe for that.';
const BUTTON = 'min-h-6 rounded-md border border-border-subtle px-2 text-micro text-text-secondary hover:bg-bg-card-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent-cyan';

const titleOf = (window: AgentWindowInfo) => window.title || 'Untitled window';

function LivePicture({ nodeId, window }: { nodeId: number; window: AgentWindowInfo }) {
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown: string | null = null;
    const refresh = async () => {
      try {
        const picture = await captureAgentWindow(nodeId, window.id);
        if (stopped) return;
        const next = URL.createObjectURL(new Blob([picture], { type: 'image/png' }));
        if (shown) URL.revokeObjectURL(shown);
        shown = next;
        setSource(next);
        setError(null);
      } catch (failure) {
        if (!stopped) setError(formatError(failure));
      }
      if (!stopped) timer = setTimeout(() => void refresh(), REFRESH_MS);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [nodeId, window.id]);

  return (
    <div className="flex min-h-32 items-center justify-center overflow-hidden rounded-sm border border-border-subtle bg-bg-base">
      {error ? <p role="status" className="p-3 text-micro text-text-muted">{error}</p>
        : source ? <img src={source} alt={`Live picture of ${titleOf(window)}`} className="max-h-[50vh] w-full object-contain" />
          : <p className="p-3 text-micro text-text-muted">Loading picture…</p>}
    </div>
  );
}

export function AgentWindowsPill({ nodeId, compact, onRun }: { nodeId: number; compact: boolean; onRun: () => void }) {
  const state = useAgentWindowsStore(s => s.byNode[nodeId]);
  const [open, setOpen] = useState(false);
  const [chosenId, setChosenId] = useState<number | null>(null);
  const [told, setTold] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const windows = state?.windows ?? [];
  const showing = open && windows.length > 0;
  const chosen = windows.find(window => window.id === chosenId) ?? windows[0];
  const id = dropdownId('agent-windows', nodeId);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useClickOutside<string>(showing ? id : null, () => setOpen(false));
  useAnchoredPosition(triggerRef, panelRef, showing);

  useEffect(() => {
    if (showing) panelRef.current?.focus({ preventScroll: true });
  }, [showing]);

  const closed = windows.length === 0;
  useEffect(() => {
    if (!closed) return;
    setOpen(false);
    setTold(false);
  }, [closed]);

  if (!chosen) return null;
  const count = `${windows.length} ${windows.length === 1 ? 'window' : 'windows'}`;

  const tell = () => {
    setTold(true);
    handoverToAgent(nodeId, HOW_TO_LOOK).catch((error: unknown) => {
      console.error(error);
      setTold(false);
    });
  };

  return (
    <div className="relative flex shrink-0 items-center" data-dropdown-for={showing ? id : undefined}>
      <button ref={triggerRef} type="button" onClick={() => setOpen(!open)}
        aria-haspopup="dialog" aria-expanded={showing}
        aria-label={`${count} open in the background. Show`} title={windows.map(titleOf).join('\n')}
        className={`flex h-6 min-w-6 items-center justify-center gap-1 text-micro text-text-secondary ring-1 ring-inset ring-border-default transition-colors hover:bg-bg-card-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent-cyan ${compact ? 'rounded-md' : 'rounded-full px-2'}`}>
        {compact ? (
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18v14H3zM3 9h18" /></svg>
        ) : count}
      </button>
      {showing && createPortal(
        <div ref={panelRef} role="dialog" aria-label="Windows in the background" tabIndex={-1} data-dropdown-for={id}
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
          }}
          className="fixed z-[100] flex max-h-[calc(100vh-8px)] w-[420px] max-w-[calc(100vw-8px)] flex-col gap-2 overflow-y-auto rounded-md border border-border-default bg-bg-overlay p-3 shadow-md outline-none">
          <p className="truncate text-label font-medium text-text-primary" title={titleOf(chosen)}>{titleOf(chosen)}</p>
          <LivePicture key={chosen.id} nodeId={nodeId} window={chosen} />
          {windows.length > 1 && (
            <div role="group" aria-label="Choose a window" className="flex flex-wrap gap-1">
              {windows.map(window => (
                <button key={window.id} type="button" aria-pressed={window.id === chosen.id}
                  onClick={() => setChosenId(window.id)}
                  className={`${BUTTON} max-w-full truncate ${window.id === chosen.id ? 'bg-bg-card-hover text-text-primary' : ''}`}>
                  {titleOf(window)}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={BUTTON} title="Starts the project's Run command on your desktop"
              onClick={() => { setOpen(false); onRun(); }}>
              Run on my screen
            </button>
            {!state.instructed && (
              <button type="button" className={BUTTON} disabled={told} onClick={tell}
                title="Sends the agent a message that explains how to see its windows">
                {told ? 'Agent told' : 'Tell the agent how to look'}
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
