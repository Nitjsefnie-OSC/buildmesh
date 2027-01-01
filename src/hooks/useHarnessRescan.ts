import { useEffect, useRef, useState } from 'react';
import { rescanHarnesses } from '../lib/tauri/provider';
import { formatError } from '../lib/errorUtils';
import { watchWindowFocus } from '../lib/windowFocus';

type RescanResult = { status: 'idle' | 'checking' | 'none' | 'failed'; error: string | null };

const IDLE: RescanResult = { status: 'idle', error: null };

export function useHarnessRescan(): RescanResult & { check: () => Promise<void> } {
  const [result, setResult] = useState(IDLE);
  const mounted = useRef(true);
  const asked = useRef(false);

  useEffect(() => {
    mounted.current = true;
    let scanning = false;
    const stop = watchWindowFocus(focused => {
      if (!focused || scanning || asked.current) return;
      scanning = true;
      rescanHarnesses()
        .catch(error => console.warn('Failed to look for agent CLIs on window focus:', error))
        .finally(() => { scanning = false; });
    });
    return () => {
      mounted.current = false;
      stop();
    };
  }, []);

  const check = async () => {
    if (asked.current) return;
    asked.current = true;
    setResult({ status: 'checking', error: null });
    let next: RescanResult;
    try {
      next = await rescanHarnesses() ? IDLE : { status: 'none', error: null };
    } catch (error) {
      next = { status: 'failed', error: formatError(error) };
    }
    asked.current = false;
    if (mounted.current) setResult(next);
  };

  return { ...result, check };
}
