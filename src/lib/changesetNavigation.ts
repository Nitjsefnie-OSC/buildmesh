import type { GitStatus } from './tauri/git';

export type ChangesetFile = GitStatus & { previous_path?: string | null };

export function filterChangesetFiles<T extends ChangesetFile>(files: T[], query: string): T[] {
  const needle = query.trim().replace(/\\/g, '/').toLowerCase();
  if (needle === '') return files;
  return files.filter((file) =>
    [file.path, file.previous_path ?? ''].some((path) => path.toLowerCase().includes(needle)),
  );
}

export function changesetPathCount(files: ChangesetFile[]): number {
  return new Set(files.map((file) => file.path)).size;
}

export interface ChangesetStep {
  index: number;
  count: number;
  previous: string | null;
  next: string | null;
}

export function changesetStep(
  files: ChangesetFile[],
  visible: ChangesetFile[],
  currentPath: string,
): ChangesetStep {
  const order = [...new Set(files.map((file) => file.path))];
  const shown = new Set(visible.map((file) => file.path));
  const stops = order.filter((path) => shown.has(path));
  const index = stops.indexOf(currentPath);
  if (index >= 0) {
    return {
      index,
      count: stops.length,
      previous: stops[index - 1] ?? null,
      next: stops[index + 1] ?? null,
    };
  }
  const at = order.indexOf(currentPath);
  const before = order.slice(0, Math.max(at, 0)).filter((path) => shown.has(path));
  return {
    index: -1,
    count: stops.length,
    previous: before[before.length - 1] ?? null,
    next: stops[before.length] ?? null,
  };
}
