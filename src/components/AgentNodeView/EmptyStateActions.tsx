import { useEffect, useRef, useState } from 'react';
import type { CanvasEmptyStateCallbacks, EmptyAction } from './CanvasEmptyState';
import { retryProviderList, useProviderReadiness } from '../../hooks/useProviderList';

/** Setup status and the terminal fallback share the empty state's scroll owner. */
export function EmptyStateActions({ repositoryReady, harnessReady, callbacks, agentMissing = false, offerMeshSetup = false, setupFirst }: {
  repositoryReady: boolean;
  harnessReady: boolean;
  callbacks: CanvasEmptyStateCallbacks;
  agentMissing?: boolean;
  offerMeshSetup?: boolean;
  setupFirst?: { className: string; other: EmptyAction };
}) {
  const readiness = useProviderReadiness();
  const [starting, setStarting] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [startingTemporary, setStartingTemporary] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function startTerminal() {
    if (inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    try {
      await callbacks.onOpenTerminal?.();
    } finally {
      inFlight.current = false;
      if (mounted.current) setStarting(false);
    }
  }

  async function startMeshSetup() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSettingUp(true);
    try {
      await callbacks.onSetUpMesh?.();
    } finally {
      inFlight.current = false;
      if (mounted.current) setSettingUp(false);
    }
  }

  async function startTemporary() {
    if (inFlight.current) return;
    inFlight.current = true;
    setStartingTemporary(true);
    try {
      await callbacks.onStartTemporaryMesh?.();
    } finally {
      inFlight.current = false;
      if (mounted.current) setStartingTemporary(false);
    }
  }

  const actionClass = 'min-h-[24px] rounded-md px-2 text-micro text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary';
  const setupButton = offerMeshSetup && callbacks.onSetUpMesh && (
    <button type="button" data-testid="canvas-empty-mesh-setup" disabled={settingUp} onClick={() => void startMeshSetup()} className={setupFirst?.className ?? actionClass}>
      {settingUp ? 'Starting setup agent…' : 'Set up this Mesh with an agent'}
    </button>
  );
  return (
    <div className="mt-3 space-y-3 text-micro text-text-secondary">
      {setupFirst && setupButton}
      <div className="flex flex-wrap justify-center gap-2">
        {setupFirst ? (
          <button type="button" data-testid={setupFirst.other.testId} onClick={setupFirst.other.onClick} className={actionClass}>
            {setupFirst.other.label}
          </button>
        ) : setupButton}
        {repositoryReady && callbacks.onOpenTerminal && (
          <button type="button" disabled={starting} onClick={() => void startTerminal()} className={actionClass}>
            {starting ? 'Starting Terminal…' : 'Start Terminal'}
          </button>
        )}
        {!repositoryReady && harnessReady && callbacks.onStartTemporaryMesh && (
          <button type="button" data-testid="canvas-empty-temporary-mesh" disabled={startingTemporary} onClick={() => void startTemporary()} className={actionClass}>
            {startingTemporary ? 'Starting…' : 'Try something in a temporary mesh'}
          </button>
        )}
        {!harnessReady && (!repositoryReady || agentMissing) && (
          <button type="button" onClick={callbacks.onOpenSetup} className={actionClass}>Agent settings</button>
        )}
      </div>
      {readiness.status === 'loading' && <p role="status">Checking available harnesses…</p>}
      {readiness.status === 'failed' && (
        <div role="alert" className="break-words text-status-error [overflow-wrap:anywhere]">
          <p>Could not check harnesses: {readiness.error}</p>
          <button type="button" onClick={retryProviderList} className={actionClass}>Retry harness check</button>
        </div>
      )}
    </div>
  );
}
