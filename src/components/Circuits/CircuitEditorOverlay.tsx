/**
 * CircuitEditorOverlay — the full-screen canvas editor shell (issue
 * #1209).
 *
 * Mounted by `AgentNodeView` next to the diff overlay whenever the uiStore's
 * `activeCircuitEditorId` is set. Same overlay discipline as
 * `CenterDiffOverlay`: the editor only *covers* the center workspace — the
 * terminal grid behind it stays mounted and every PTY keeps running via
 * the TerminalManager singleton, so closing returns to the exact grid.
 *
 * Owns the data plumbing (circuit row + run ledgers + live
 * `circuit-run-updated` refetch) so the inner `CircuitFlowEditor` can stay
 * a pure function of its props.
 */

import { useCallback, useEffect, useState } from 'react';
import { formatError } from '../../lib/errorUtils';
import { subscribeCircuitRunUpdates } from '../../lib/streams/circuitRunStream';
import {
  getCircuit,
  listCircuitRuns,
  type AutopilotCircuit,
  type CircuitRunDetail,
} from '../../lib/tauri';
import { useUIStore } from '../../stores/uiStore';
import { CircuitFlowEditor } from './CircuitFlowEditor';
import { LoadingState } from '../shared/Spinner';

export function CircuitEditorOverlay() {
  const circuitId = useUIStore((s) => s.activeCircuitEditorId);
  const closeCircuitEditor = useUIStore((s) => s.closeCircuitEditor);

  if (circuitId === null) return null;
  return (
    <LoadedCircuitEditor
      key={circuitId}
      circuitId={circuitId}
      onClose={closeCircuitEditor}
    />
  );
}

function LoadedCircuitEditor({
  circuitId,
  onClose,
}: {
  circuitId: number;
  onClose: () => void;
}) {
  const [circuit, setCircuit] = useState<AutopilotCircuit | null>(null);
  const [runs, setRuns] = useState<CircuitRunDetail[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Bumped after saves so a stale graph_json refetches.
  const [version, setVersion] = useState(0);
  const chatOpen = useUIStore(s => s.viewMode === 'chat');

  // The canvas needs only the circuit, so it does not wait for the run ledger.
  // A failed re-read must not take the canvas away: it holds unsaved edits.
  const load = useCallback(async () => {
    const circuitRead = getCircuit(circuitId).then(setCircuit);
    const runsRead = listCircuitRuns(circuitId, 30).then(setRuns);
    const failure = (await Promise.allSettled([circuitRead, runsRead])).find(result => result.status === 'rejected');
    if (failure) {
      console.error('Failed to load circuit for editing:', failure.reason);
      setError(formatError(failure.reason));
    } else {
      setError(null);
    }
  }, [circuitId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  // Live runs: the worker emits on every state change; refetch so node
  // overlays pulse/check/alert without leaving the canvas.
  //
  // `circuit-run-updated` is owned by `lib/streams/circuitRunStream`
  // (issue #2531): one backend subscription for the whole app, and this
  // overlay reads the typed updates instead of matching a raw payload.
  useEffect(() => {
    let disposed = false;
    const release = subscribeCircuitRunUpdates(() => {
      if (!disposed) void load();
    });
    return () => {
      disposed = true;
      release();
    };
  }, [load]);

  if (error !== null && circuit === null) {
    return (
      <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 bg-bg-base" data-testid="circuit-editor-overlay">
        <p className="text-meta text-status-error">{error}</p>
        <button type="button" onClick={onClose} className="px-2 py-1 rounded-md bg-accent-cyan/15 text-accent-cyan text-micro">
          {chatOpen ? 'Back to Chat' : 'Back to Terminals'}
        </button>
      </div>
    );
  }

  if (circuit === null) {
    return (
      <div className="absolute inset-0 z-40 bg-bg-base" data-testid="circuit-editor-overlay">
        <LoadingState label="Loading circuit…" />
      </div>
    );
  }

  return (
    <div className="absolute inset-0 z-40 flex flex-col" data-testid="circuit-editor-overlay">
      {error !== null && (
        <p role="alert" className="shrink-0 bg-bg-base px-3 py-1 text-micro text-status-error break-words">
          Could not refresh this circuit: {error}. Your edits are kept.
        </p>
      )}
      <div className="relative min-h-0 flex-1">
      <CircuitFlowEditor
        key={circuit.id}
        circuit={circuit}
        runs={runs}
        onClose={onClose}
        onSaved={() => setVersion((v) => v + 1)}
      />
      </div>
    </div>
  );
}
