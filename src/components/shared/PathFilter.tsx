import { useRef } from 'react';

export interface PathFilterProps {
  query: string;
  onQueryChange: (query: string) => void;
  matching: number;
  total: number;
}

export function PathFilter({ query, onQueryChange, matching, total }: PathFilterProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const active = query.trim() !== '';
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <input
        ref={inputRef}
        type="text"
        data-testid="path-filter"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || query === '' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onQueryChange('');
        }}
        placeholder="Filter by path…"
        aria-label="Filter files by path"
        autoComplete="off"
        spellCheck={false}
        className="min-h-[24px] min-w-0 flex-1 basis-32 rounded-md border border-border-default bg-bg-input px-2 text-micro text-text-primary placeholder:text-text-muted transition-colors focus:border-accent-cyan focus:outline-none"
      />
      {query !== '' && (
        <button
          type="button"
          data-testid="path-filter-clear"
          onClick={() => {
            onQueryChange('');
            inputRef.current?.focus();
          }}
          className="min-h-[24px] shrink-0 rounded-md px-2 text-micro text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary"
        >
          Clear
        </button>
      )}
      <span
        role="status"
        data-testid="path-filter-count"
        className={active ? 'shrink-0 text-micro text-text-secondary' : 'sr-only'}
      >
        {active ? `${matching} of ${total} ${total === 1 ? 'file' : 'files'}` : ''}
      </span>
    </div>
  );
}
