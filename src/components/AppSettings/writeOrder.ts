export function createWriteOrder<T>() {
  const entries = new Map<string, { stored: T; storedBy: number; started: number; pending: number }>();
  return {
    idle: () => entries.size === 0,
    begin(key: string, current: T, next: T) {
      const entry = entries.get(key) ?? { stored: current, storedBy: 0, started: 0, pending: 0 };
      entries.set(key, entry);
      const order = ++entry.started;
      entry.pending += 1;
      return (saved: boolean): { stored: T } | null => {
        if (saved && order > entry.storedBy) {
          entry.stored = next;
          entry.storedBy = order;
        }
        entry.pending -= 1;
        if (entry.pending > 0) return null;
        entries.delete(key);
        return { stored: entry.stored };
      };
    },
  };
}

export function inOrder<T>(rows: T[], ids: string[], idOf: (row: T) => string): T[] {
  return [
    ...ids.flatMap(id => rows.filter(row => idOf(row) === id)),
    ...rows.filter(row => !ids.includes(idOf(row))),
  ];
}
