/**
 * A refresh failed while rows from an earlier read are still on screen. It sits
 * outside the scroller, so it cannot scroll out of sight.
 */
export function ProbeRefreshError({ error, testId }: { error: string; testId?: string }) {
  return (
    <div role="alert" data-testid={testId} title={error}
      className="shrink-0 px-3 py-1 text-micro text-status-error break-words">
      <span className="font-semibold">Refresh failed:</span>{' '}
      <span className="break-words">{error}</span>
      {' — showing last known data'}
    </div>
  );
}
