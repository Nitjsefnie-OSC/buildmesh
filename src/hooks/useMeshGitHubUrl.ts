import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { getGitHubUrlForMesh } from '../lib/tauri';
import { isMeshGitUnavailable } from '../lib/meshFolder';

const urlClient = createDualKeyCache<number, string | null>({
  fetcher: getGitHubUrlForMesh,
  name: 'useMeshGitHubUrl',
  stopOnError: isMeshGitUnavailable,
});

export function useMeshGitHubUrl(meshId: number | null, meshPath: string | null): {
  url: string | null;
  loading: boolean;
  noGitHubRemote: boolean;
  refresh: () => void;
} {
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    urlClient,
    meshId,
    meshPath,
  );
  return {
    url: data,
    loading,
    noGitHubRemote: meshId !== null && data === null && !loading && error === null,
    refresh,
  };
}
