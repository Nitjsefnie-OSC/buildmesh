import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { claimDiffFind, diffFindHasKeyboard, isDiffFindKey } from '../../lib/diffFindShortcut';
import { isMac } from '../../lib/platform';
import { diffFindStatus, type DiffFindAnchor, type DiffFindReport } from './diffFind';
import type { DiffFindRequest } from './useDiffFind';

export interface DiffFindControls {
  open: boolean;
  request: DiffFindRequest;
  status: string;
  hasMatches: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  barRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  show: () => void;
  close: () => void;
  search: (query: string) => void;
  step: (delta: 1 | -1) => void;
}

export function useDiffFindControls(
  overlayRef: RefObject<HTMLElement | null>,
  findable: boolean,
  filePath: string | null,
): DiffFindControls {
  const [opened, setOpened] = useState(false);
  const [query, setQuery] = useState('');
  const [anchor, setAnchor] = useState<DiffFindAnchor | null>(null);
  const [jump, setJump] = useState(0);
  const [report, setReport] = useState<DiffFindReport | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const open = opened && findable;

  const [searchedPath, setSearchedPath] = useState(filePath);
  if (searchedPath !== filePath) {
    setSearchedPath(filePath);
    setAnchor(null);
  }

  const show = useCallback(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
      return;
    }
    const focused = document.activeElement;
    cameFrom.current = focused instanceof HTMLElement && overlayRef.current?.contains(focused)
      ? focused
      : null;
    setOpened(true);
  }, [overlayRef]);

  const close = useCallback(() => {
    const focused = document.activeElement;
    if (!overlayRef.current?.contains(focused) || barRef.current?.contains(focused)) {
      const target = cameFrom.current?.isConnected ? cameFrom.current : buttonRef.current;
      target?.focus({ preventScroll: true });
    }
    setOpened(false);
    setQuery('');
    setAnchor(null);
  }, [overlayRef]);

  const search = useCallback((next: string) => {
    setQuery(next);
    setAnchor(null);
    setJump((count) => count + 1);
  }, []);

  const step = useCallback((delta: 1 | -1) => {
    if (!report || report.matches.length === 0) return;
    const count = report.matches.length;
    const match = report.matches[(report.index + delta + count) % count];
    setAnchor({ ...match, path: report.sections[match.section].path });
    setJump((value) => value + 1);
  }, [report]);

  useEscapeKey(close, open);

  useEffect(() => {
    if (!findable || !overlayRef.current) return;
    const release = claimDiffFind(overlayRef.current);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isDiffFindKey(event) || !diffFindHasKeyboard()) return;
      event.preventDefault();
      event.stopPropagation();
      show();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      release();
    };
  }, [findable, overlayRef, show]);

  const request = useMemo<DiffFindRequest>(
    () => ({ query, anchor, jump, report: setReport }),
    [query, anchor, jump],
  );

  return {
    open,
    request,
    status: diffFindStatus(query, report),
    hasMatches: (report?.matches.length ?? 0) > 0,
    buttonRef,
    barRef,
    inputRef,
    show,
    close,
    search,
    step,
  };
}

export function DiffFindButton({ find }: { find: DiffFindControls }) {
  return (
    <button
      ref={find.buttonRef}
      type="button"
      data-testid="diff-find-toggle"
      aria-expanded={find.open}
      onClick={find.open ? find.close : find.show}
      title={`Find in this file (${isMac ? '⌘+F' : 'Ctrl+F'})`}
      className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-micro text-text-secondary hover:text-accent-cyan hover:bg-bg-card transition-colors border border-border-subtle shrink-0"
    >
      Find
    </button>
  );
}

const BUTTON_CLASS =
  'inline-flex min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded-md px-1 text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent';

export function DiffFindBar({ find }: { find: DiffFindControls }) {
  const { barRef, inputRef, request, status, hasMatches, search, step, close } = find;

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, [inputRef]);

  return (
    <div
      ref={barRef}
      role="search"
      aria-label="Find in this file"
      data-testid="diff-find"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 border-b border-border-subtle bg-bg-surface shrink-0"
    >
      <input
        ref={inputRef}
        type="text"
        value={request.query}
        onChange={(event) => search(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          step(event.shiftKey ? -1 : 1);
        }}
        placeholder="Find in this file…"
        aria-label="Find in this file"
        autoComplete="off"
        spellCheck={false}
        className="min-h-[24px] w-40 min-w-0 max-w-sm grow rounded-md border border-border-default bg-bg-input px-2 text-micro text-text-primary placeholder:text-text-muted transition-colors focus:border-accent-cyan focus:outline-none"
      />
      <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" aria-disabled={!hasMatches} onClick={() => step(-1)} className={BUTTON_CLASS}>
        <BarIcon path="m3 10 5-5 5 5" />
      </button>
      <button type="button" aria-label="Next match" title="Next match (Enter)" aria-disabled={!hasMatches} onClick={() => step(1)} className={BUTTON_CLASS}>
        <BarIcon path="m3 6 5 5 5-5" />
      </button>
      <button type="button" aria-label="Close find" title="Close (Esc)" onClick={close} className={BUTTON_CLASS}>
        <BarIcon path="M3 3l10 10M13 3 3 13" />
      </button>
      <span role="status" data-testid="diff-find-status" className="text-micro text-text-secondary">
        {status}
      </span>
    </div>
  );
}

function BarIcon({ path }: { path: string }) {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}
