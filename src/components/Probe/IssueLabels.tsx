import { useRef, useState } from 'react';
import { useAsyncEffect } from '../../hooks/useAsyncEffect';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { formatError } from '../../lib/errorUtils';
import { setIssueLabel, type GitHubIssue } from '../../lib/tauri';

export function IssueLabels({ meshId, issue, triggers, repositoryLabels, labelsLoading, labelsError, onRetryLabels, onChange, onError }: {
  meshId: number;
  issue: GitHubIssue;
  triggers: Map<string, string[]>;
  repositoryLabels: string[];
  labelsLoading: boolean;
  labelsError: string | null;
  onRetryLabels: () => void;
  onChange: (label: string, present: boolean) => void;
  onError: (error: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  // Tag edits on their way to GitHub, lower-cased label to wanted state. The row
  // shows them at once; a failed write drops its entry, which is the rollback.
  const [pendingEdits, setPendingEdits] = useState<ReadonlyMap<string, { label: string; present: boolean }>>(new Map());
  const busy = pendingEdits.size > 0;
  const [writeError, setWriteError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lifetime = useRef<AbortSignal | null>(null);
  const inFlight = useRef(new Set<string>());
  const editorId = `issue-tags-${meshId}-${issue.number}`;
  const watched = (label: string) => triggers.get(label.toLowerCase());
  const tooltip = (label: string) => {
    const names = watched(label);
    return names ? `Watched by enabled Autopilot Circuit: ${names.join(', ')}. Eligible for pickup on the next poll; dependencies and existing runs still apply.` : label;
  };

  useAsyncEffect(signal => { lifetime.current = signal; }, []);
  useClickOutside(open ? editorId : null, () => setOpen(false));
  useEscapeKey(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, open);

  const toggle = async (label: string, present: boolean) => {
    const key = label.toLowerCase();
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPendingEdits(edits => new Map(edits).set(key, { label, present }));
    setWriteError(null);
    try {
      await setIssueLabel(meshId, issue.number, label, present);
      // The tab owns reconciliation even if its filter unmounts this row.
      onChange(label, present);
    } catch (err) {
      const error = formatError(err);
      if (!lifetime.current?.aborted) setWriteError(error);
      else onError(error);
    } finally {
      inFlight.current.delete(key);
      if (!lifetime.current?.aborted) setPendingEdits(edits => {
        const next = new Map(edits);
        next.delete(key);
        return next;
      });
    }
  };

  const isPending = (label: string) => pendingEdits.has(label.toLowerCase());
  const adding = [...pendingEdits.values()].filter(edit => edit.present).map(edit => edit.label);
  const labels = [
    ...issue.labels.filter(label => pendingEdits.get(label.toLowerCase())?.present !== false),
    ...adding.filter(label => !issue.labels.some(value => value.toLowerCase() === label.toLowerCase())),
  ];

  // Keep watched labels visible even when the issue has many ordinary tags.
  const watchedLabels = labels.filter(label => watched(label));
  const ordered = [...watchedLabels, ...labels.filter(label => !watched(label))];
  const visible = ordered.slice(0, Math.max(3, watchedLabels.length));
  const choices = [...new Set([...issue.labels, ...repositoryLabels])]
    .filter(label => label.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(!!watched(b)) - Number(!!watched(a)) || a.localeCompare(b));

  return (
    <div className="flex flex-wrap items-center gap-1 min-w-0 max-w-full" data-dropdown-for={editorId}>
      {visible.map(label => (
        <span key={label} data-issue-label={label} data-circuit-trigger-label={watched(label) ? label : undefined}
          title={isPending(label) ? `Saving ${label}…` : tooltip(label)}
          className={`max-w-full break-all rounded-md border px-1.5 py-px text-micro ${watched(label) ? 'border-accent-violet/40 bg-accent-violet/10 text-accent-violet-strong font-medium' : 'border-border-subtle bg-bg-card text-text-secondary'} ${isPending(label) ? 'opacity-60' : ''}`}>
          {watched(label) && <span aria-hidden="true">⚡ </span>}{label}
        </span>
      ))}
      {ordered.length > visible.length && (
        <button type="button" title={ordered.slice(visible.length).join(', ')}
          aria-label={`Show ${ordered.length - visible.length} more tags for issue #${issue.number}`} onClick={() => setOpen(true)}
          className="rounded-md px-1.5 py-px text-micro text-text-secondary hover:text-text-primary">
          +{ordered.length - visible.length}
        </button>
      )}
      <button type="button" ref={triggerRef} aria-label={`Edit tags for issue #${issue.number}`} title="Edit tags"
        aria-expanded={open} aria-controls={editorId} onClick={() => setOpen(value => !value)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:text-accent-cyan focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-cyan">
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M20 13l-7 7a2 2 0 0 1-3 0l-8-8V2h10l8 8a2 2 0 0 1 0 3Z" /><circle cx="7" cy="7" r="1" />
        </svg>
      </button>
      {open && (
        <div id={editorId} role="group" aria-label={`Tags for issue #${issue.number}`} aria-busy={busy || labelsLoading}
          className="basis-full min-w-0 rounded-md border border-border-default bg-bg-input p-2 space-y-2">
          <input type="text" aria-label="Filter tags" placeholder="Filter tags…" value={search} onChange={event => setSearch(event.target.value)}
            className="w-full min-w-0 rounded-sm border border-border-default bg-bg-input px-2 py-1 text-micro text-text-primary focus:outline-none focus:border-accent-cyan" />
          {labelsLoading && <p role="status" className="text-micro text-text-secondary">Loading tags…</p>}
          {labelsError && <div role="alert" className="text-micro text-accent-red break-words">
            {labelsError}<button type="button" onClick={onRetryLabels} className="block text-accent-cyan">Retry loading tags</button>
          </div>}
          {!labelsLoading && !labelsError && <div className="max-h-48 overflow-y-auto overflow-x-hidden space-y-1">
            {choices.map(label => (
              <label key={label} title={tooltip(label)} className={`flex items-start gap-2 text-micro break-all ${watched(label) ? 'text-accent-violet-strong' : 'text-text-secondary'}`}>
                <input type="checkbox" checked={labels.some(value => value.toLowerCase() === label.toLowerCase())} disabled={isPending(label)}
                  onChange={event => void toggle(label, event.target.checked)} className="mt-0.5 shrink-0 accent-accent-cyan disabled:opacity-40" />
                <span>{label}{watched(label) && <span className="block text-micro">Autopilot</span>}</span>
              </label>
            ))}
            {choices.length === 0 && <p className="text-micro text-text-secondary">{search ? 'No matching tags' : 'No repository labels'}</p>}
          </div>}
          {busy && <p role="status" className="text-micro text-text-secondary">Saving tags…</p>}
        </div>
      )}
      {writeError && <p role="alert" className="basis-full text-micro text-accent-red break-words">{writeError}</p>}
    </div>
  );
}
