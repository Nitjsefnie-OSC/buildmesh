import { useEffect, useRef, useState } from 'react';
import { formatError } from '../../lib/errorUtils';
import { updateMeshCircuitRunCapacity } from '../../lib/tauri';
import { useMeshStore } from '../../stores/meshStore';

/** Mount with a mesh-id key so an old save cannot update the next mesh's controls. */
export function CircuitRunCapacity({ meshId, capacity }: { meshId: number; capacity: number }) {
  // The chosen value shows at once and stays until the mesh list confirms it.
  const [chosen, setChosen] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const latestSave = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save(value: number) {
    if (inFlight.current) return;
    inFlight.current = true;
    const id = ++latestSave.current;
    const previous = chosen;
    setChosen(value);
    setSaving(true);
    setError(null);
    const isLatest = () => mounted.current && latestSave.current === id;
    try {
      await updateMeshCircuitRunCapacity(meshId, value);
    } catch (cause) {
      if (isLatest()) {
        setChosen(previous);
        setError(formatError(cause));
      }
      return;
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
    try {
      await useMeshStore.getState().refreshMeshes();
      if (isLatest()) setChosen(null);
    } catch (cause) {
      // The write is stored, so keep showing it.
      if (isLatest()) setError(`Saved, but the mesh list could not be refreshed: ${formatError(cause)}`);
    }
  }

  return <>
    <label className="block text-micro text-text-secondary mb-2">
      Max concurrent circuit runs
      <select aria-label="Max concurrent circuit runs" value={chosen ?? capacity} disabled={saving}
        className="mt-1 block w-full rounded-sm border border-border-subtle bg-bg-card p-1"
        onChange={(event) => void save(Number(event.target.value))}>
        {[1, 2, 3, 4, 5, 6, 7, 8].map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>
    {error && <p role="alert" className="text-micro text-status-error mb-2">{error}</p>}
  </>;
}
