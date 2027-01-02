import type { DirectoryListing, FileNode } from '../../../src/lib/tauri';

export interface TreeNode extends FileNode {
  children: TreeNode[];
}

export const fileNode = (path: string): TreeNode => ({
  name: path.slice(path.lastIndexOf('/') + 1), path, is_dir: false, children: [],
});

export const folderNode = (path: string, children: TreeNode[]): TreeNode => ({
  ...fileNode(path), is_dir: true, children,
});

const findNode = (node: TreeNode, path: string): TreeNode | undefined =>
  node.path === path ? node : node.children.map(child => findNode(child, path)).find(found => found !== undefined);

export const requestedPaths = (args: unknown): string[] => (args as { paths: string[] }).paths;

export const listTree = (root: TreeNode, args: unknown): DirectoryListing[] => requestedPaths(args).map(path => {
  const folder = findNode(root, path);
  return {
    path,
    entries: (folder?.children ?? []).map(({ name, path: child, is_dir }) => ({ name, path: child, is_dir })),
    error: folder ? null : `Path does not exist: ${path}`,
  };
});
