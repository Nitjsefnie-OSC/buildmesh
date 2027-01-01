import { useHarnessRescan } from '../../hooks/useHarnessRescan';

export function CheckAgain({ className }: { className: string }) {
  const { status, error, check } = useHarnessRescan();
  return (
    <>
      <button type="button" aria-disabled={status === 'checking'} onClick={() => void check()} className={className}>
        {status === 'checking' ? 'Checking…' : 'Check again'}
      </button>
      <p role="status" className="mt-1 text-micro text-text-secondary wrap-anywhere">
        {status === 'none' && 'No new agent CLI found. Check that its command runs in a new terminal.'}
        {status === 'failed' && `Could not check for agent CLIs: ${error}`}
      </p>
    </>
  );
}
