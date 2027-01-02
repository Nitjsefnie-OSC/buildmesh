import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGitPathInvalidation } from '../../hooks/useGitPathInvalidation';
import { formatError } from '../../lib/errorUtils';
import { listDirectories, type DirectoryListing, type FileNode } from '../../lib/tauri/files';

type Listings = ReadonlyMap<string, DirectoryListing>;

export type VisibleRow =
  | { kind: 'entry'; key: string; depth: number; node: FileNode }
  | { kind: 'loading'; key: string; depth: number; parent: string }
  | { kind: 'error'; key: string; depth: number; parent: string; error: string };

interface DirectoryListingsOptions {
  rootPath: string;
  watchPath: string;
  expandedPaths: ReadonlySet<string>;
  showHidden: boolean;
}

const sameListing = (a: DirectoryListing | undefined, b: DirectoryListing): boolean =>
  a !== undefined && a.error === b.error && a.entries.length === b.entries.length
  && a.entries.every((entry, index) => {
    const other = b.entries[index];
    return entry.path === other.path && entry.name === other.name && entry.is_dir === other.is_dir;
  });

const withAnswers = (listings: Listings, answers: DirectoryListing[]): Listings => {
  const changed = answers.filter(answer => !sameListing(listings.get(answer.path), answer));
  return changed.length === 0
    ? listings
    : new Map([...listings, ...changed.map(answer => [answer.path, answer] as const)]);
};

function walk(listings: Listings, { rootPath, expandedPaths, showHidden }: Omit<DirectoryListingsOptions, 'watchPath'>) {
  const rows: VisibleRow[] = [];
  const openPaths = rootPath ? [rootPath] : [];
  const visit = (path: string, depth: number) => {
    for (const node of listings.get(path)?.entries ?? []) {
      if (!showHidden && node.name.startsWith('.')) continue;
      rows.push({ kind: 'entry', key: node.path, depth, node });
      if (!node.is_dir || !expandedPaths.has(node.path)) continue;
      openPaths.push(node.path);
      const listing = listings.get(node.path);
      const below = { key: `${node.path}\0`, depth: depth + 1, parent: node.path };
      if (!listing) rows.push({ kind: 'loading', ...below });
      else if (listing.error !== null) rows.push({ kind: 'error', ...below, error: listing.error });
      else visit(node.path, depth + 1);
    }
  };
  visit(rootPath, 0);
  return { rows, openPaths };
}

export function useDirectoryListings({ rootPath, watchPath, expandedPaths, showHidden }: DirectoryListingsOptions) {
  const [listings, setListings] = useState<Listings>(() => new Map());
  const { rows, openPaths } = useMemo(
    () => walk(listings, { rootPath, expandedPaths, showHidden }),
    [listings, rootPath, expandedPaths, showHidden],
  );

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const lastRequest = useRef(0);
  const requestOf = useRef(new Map<string, number>());
  const read = useCallback(async (paths: string[]) => {
    const request = ++lastRequest.current;
    for (const path of paths) requestOf.current.set(path, request);
    let answers: DirectoryListing[];
    try {
      answers = await listDirectories(paths);
    } catch (e) {
      const error = formatError(e);
      answers = paths.map(path => ({ path, entries: [], error }));
    }
    if (!mounted.current) return;
    const current = answers.filter(answer => requestOf.current.get(answer.path) === request);
    setListings(before => withAnswers(before, current));
  }, []);

  const opened = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const before = opened.current;
    opened.current = new Set(openPaths);
    const added = openPaths.filter(path => !before.has(path));
    if (added.length > 0) void read(added);
  }, [openPaths, read]);

  const refreshing = useRef(false);
  const refreshAgain = useRef(false);
  const refresh = useCallback(async () => {
    refreshAgain.current = true;
    if (refreshing.current) return;
    refreshing.current = true;
    while (mounted.current && refreshAgain.current && opened.current.size > 0) {
      refreshAgain.current = false;
      await read([...opened.current]);
    }
    refreshing.current = false;
  }, [read]);
  useGitPathInvalidation(watchPath, () => { void refresh(); }, { minRefetchIntervalMs: 2_000 });

  const retry = useCallback((path: string) => {
    setListings(before => new Map([...before].filter(([listed]) => listed !== path)));
    void read([path]);
  }, [read]);

  return { root: listings.get(rootPath), rows, retry };
}
