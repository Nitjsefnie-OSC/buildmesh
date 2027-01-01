const KEY = 'buildmesh.wanted-mesh-setups';

function wantedPaths(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
  } catch { return []; }
}

function save(paths: string[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(paths)); } catch {}
}

export function isMeshSetupWanted(path: string): boolean {
  return wantedPaths().includes(path);
}

export function rememberMeshSetup(path: string): void {
  if (!isMeshSetupWanted(path)) save([...wantedPaths(), path]);
}

export function forgetMeshSetup(path: string): void {
  if (isMeshSetupWanted(path)) save(wantedPaths().filter(wanted => wanted !== path));
}
