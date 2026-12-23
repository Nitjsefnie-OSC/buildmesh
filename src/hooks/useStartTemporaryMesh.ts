import { useCallback, useEffect, useRef, useState } from 'react';
import { startTemporaryMesh } from '../lib/temporaryMesh';

export function useStartTemporaryMesh(): { starting: boolean; start: () => void } {
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const start = useCallback(() => {
    setStarting(true);
    void startTemporaryMesh().finally(() => {
      if (mounted.current) setStarting(false);
    });
  }, []);
  return { starting, start };
}
