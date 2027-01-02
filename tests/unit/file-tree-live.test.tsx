import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { FileTree } from '../../src/components/FileTree/FileTree';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import type { DirectoryListing } from '../../src/lib/tauri';
import { changedFileList } from './helpers/changedFileList';
import { fileNode, folderNode, listTree, requestedPaths, type TreeNode } from './helpers/directoryListings';

let root: TreeNode;
let respond: (args: unknown) => Promise<DirectoryListing[]>;

const requests = () => vi.mocked(invoke).mock.calls
  .filter(([cmd]) => cmd === 'list_directories').map(([, args]) => requestedPaths(args));
const names = () => screen.queryAllByRole('treeitem').map(row => row.textContent);
const row = (name: string) => screen.findByRole('treeitem', { name });
const open = async (name: string) => { fireEvent.click(await row(name)); };
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

let clock = 0;
const gitChanged = async () => {
  clock += 10_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  await act(async () => { await emit('git-changed', { path: '/repo' }); });
  await settle();
};

interface Props { rootPath?: string; showHidden?: boolean; selectedFile?: string }
const tree = (props: Props = {}) => (
  <FileTree rootPath={props.rootPath ?? '/repo'} gitRootPath="/repo" showGitStatus={false} selectedFile={props.selectedFile ?? null}
    onFileSelect={() => {}} onUnchangedFileSelect={() => {}} showHidden={props.showHidden} />
);
const mount = (props: Props = {}) => render(tree(props));

function deferred() {
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  return { gate, answer };
}

beforeEach(() => {
  clock = Date.now();
  resetPathInvalidatedCacheForTests();
  root = folderNode('/repo', [
    folderNode('/repo/src', [folderNode('/repo/src/lib', [fileNode('/repo/src/lib/deep.ts')]), fileNode('/repo/src/app.ts')]),
    fileNode('/repo/README.md'),
  ]);
  respond = args => Promise.resolve(listTree(root, args));
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((cmd: string, args) => {
    if (cmd === 'list_directories') return respond(args);
    return Promise.resolve(cmd === 'get_git_status' ? changedFileList([]) : null);
  });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('FileTree reads folders as they are opened', () => {
  it('opens a folder on the sixth level', async () => {
    const levels = [1, 2, 3, 4, 5, 6].map(level => `l${level}`);
    root = folderNode('/repo', [levels.reduceRight<TreeNode>(
      (below, _name, index) => folderNode(`/repo/${levels.slice(0, index + 1).join('/')}`, [below]),
      fileNode(`/repo/${levels.join('/')}/leaf.ts`),
    )]);
    mount();
    for (const level of levels) await open(level);
    expect(await row('leaf.ts')).toBeTruthy();
    expect(names()).toEqual([...levels, 'leaf.ts']);
  });

  it('asks only for the root until a folder is opened', async () => {
    root.children.unshift(folderNode('/repo/node_modules', Array.from({ length: 2_000 }, (_, i) => fileNode(`/repo/node_modules/p${i}`))));
    mount();
    await row('node_modules');
    await open('src');
    await row('app.ts');
    expect(requests()).toEqual([['/repo'], ['/repo/src']]);
  });

  it('shows a loading row below a folder that is being read, and moves the focus on to its first child', async () => {
    const { gate, answer } = deferred();
    mount();
    const src = await row('src');
    respond = async args => { await gate; return listTree(root, args); };
    src.focus();
    fireEvent.keyDown(src, { key: 'ArrowRight' });
    expect(names()).toEqual(['src', 'Loading…', 'README.md']);
    fireEvent.keyDown(src, { key: 'ArrowRight' });
    expect(document.activeElement?.textContent).toBe('Loading…');
    answer();
    const lib = await row('lib');
    expect(document.activeElement).toBe(lib);
    expect(names()).toEqual(['src', 'lib', 'app.ts', 'README.md']);
  });

  it('names a folder that cannot be read and reads it again on Enter', async () => {
    mount();
    await row('src');
    respond = args => Promise.resolve(requestedPaths(args).map(path => ({ path, entries: [], error: 'Access is denied' })));
    await open('src');
    const failed = await row('Retry: Access is denied');
    expect(names()).toEqual(['src', 'Retry: Access is denied', 'README.md']);
    respond = args => Promise.resolve(listTree(root, args));
    failed.focus();
    fireEvent.keyDown(failed, { key: 'Enter' });
    const lib = await row('lib');
    expect(document.activeElement).toBe(lib);
  });

  it('reads a folder again when it is reopened', async () => {
    mount();
    await open('src');
    await row('app.ts');
    await open('src');
    root.children[0].children.push(fileNode('/repo/src/new.ts'));
    await open('src');
    expect(await row('new.ts')).toBeTruthy();
  });
});

describe('FileTree follows the disk', () => {
  it('shows new and removed files in every open folder after one request', async () => {
    mount({ selectedFile: '/repo/src/app.ts' });
    await open('src');
    await open('lib');
    await row('deep.ts');
    root.children[0].children[0].children = [fileNode('/repo/src/lib/new.ts')];
    root.children.push(folderNode('/repo/added', []));
    const before = requests().length;
    await gitChanged();
    expect(names()).toEqual(['src', 'lib', 'new.ts', 'app.ts', 'README.md', 'added']);
    expect(requests().slice(before)).toEqual([['/repo', '/repo/src', '/repo/src/lib']]);
    expect((await row('app.ts')).className).toContain('bg-bg-overlay');
  });

  it('keeps the focus on its row when rows appear above it', async () => {
    mount();
    const readme = await row('README.md');
    readme.focus();
    root.children.unshift(folderNode('/repo/added', []));
    await gitChanged();
    expect(names()).toEqual(['added', 'src', 'README.md']);
    expect(document.activeElement).toBe(readme);
    expect(screen.getAllByRole('treeitem').map(item => item.tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.keyDown(readme, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('src');
  });

  it.each([true, false])('gives the place of a removed row to the next one, and the focus only if it was there (%s)', async focused => {
    mount();
    const src = await row('src');
    src.focus();
    if (!focused) src.blur();
    root.children.shift();
    await gitChanged();
    const readme = await row('README.md');
    expect(readme.tabIndex).toBe(0);
    expect(document.activeElement === readme).toBe(focused);
  });

  it('reads a folder again that was deleted and came back', async () => {
    mount();
    await open('src');
    await row('app.ts');
    const [src] = root.children.splice(0, 1);
    await gitChanged();
    expect(names()).toEqual(['README.md']);
    root.children.unshift({ ...src, children: [fileNode('/repo/src/other.ts')] });
    await gitChanged();
    await waitFor(() => expect(names()).toEqual(['src', 'other.ts', 'README.md']));
  });

  it('runs one read at a time and one more for the changes that came meanwhile', async () => {
    mount();
    await row('src');
    const { gate, answer } = deferred();
    respond = async args => { await gate; return listTree(root, args); };
    const before = requests().length;
    await gitChanged();
    await gitChanged();
    await gitChanged();
    expect(requests().length - before).toBe(1);
    root.children.push(fileNode('/repo/late.ts'));
    answer();
    expect(await row('late.ts')).toBeTruthy();
    await settle();
    expect(requests().length - before).toBe(2);
  });

  it('does not let an older answer replace a newer one', async () => {
    mount();
    await open('src');
    await row('app.ts');
    const { gate, answer } = deferred();
    const old = listTree(root, { paths: ['/repo', '/repo/src'] });
    respond = async () => { await gate; return old; };
    await gitChanged();
    respond = args => Promise.resolve(listTree(root, args));
    root.children[0].children.push(fileNode('/repo/src/new.ts'));
    await open('src');
    await open('src');
    await row('new.ts');
    answer();
    await settle();
    expect(names()).toContain('new.ts');
  });

  it('keeps the open folders across a root that cannot be read for a while', async () => {
    mount();
    await open('src');
    await row('app.ts');
    respond = () => Promise.reject(new Error('The network name is no longer available'));
    await gitChanged();
    expect(screen.getByRole('alert').textContent).toContain('no longer available');
    respond = args => Promise.resolve(listTree(root, args));
    await gitChanged();
    expect(names()).toEqual(['src', 'lib', 'app.ts', 'README.md']);
  });
});

describe('FileTree starts afresh', () => {
  it('reads nothing more once it is gone', async () => {
    const { unmount } = mount();
    await row('src');
    const { gate, answer } = deferred();
    respond = async args => { await gate; return listTree(root, args); };
    const before = requests().length;
    await gitChanged();
    await gitChanged();
    unmount();
    answer();
    await settle();
    expect(requests().length - before).toBe(1);
  });

  it('reads an opened folder again that becomes the root, with every folder closed', async () => {
    const { rerender } = mount();
    await open('src');
    await open('lib');
    (await row('deep.ts')).focus();
    root.children[0].children.push(fileNode('/repo/src/new.ts'));
    const before = requests().length;
    rerender(tree({ rootPath: '/repo/src' }));
    await settle();
    expect(names()).toEqual(['lib', 'app.ts', 'new.ts']);
    expect(requests().slice(before)).toEqual([['/repo/src']]);
    expect(screen.getAllByRole('treeitem').map(item => item.tabIndex)).toEqual([0, -1, -1]);
  });

  it('does not show what the last root answers late', async () => {
    const { gate, answer } = deferred();
    respond = async args => { await gate; return listTree(root, args); };
    const { rerender } = mount();
    respond = args => Promise.resolve(listTree(root, args));
    rerender(tree({ rootPath: '/repo/src' }));
    await row('app.ts');
    answer();
    await settle();
    expect(names()).toEqual(['lib', 'app.ts']);
  });
});

describe('FileTree hidden files', () => {
  it('leaves out names with a dot, and does not read a hidden folder', async () => {
    root.children.unshift(folderNode('/repo/.github', [fileNode('/repo/.github/ci.yml')]));
    const { rerender } = mount();
    await open('.github');
    await row('ci.yml');
    rerender(tree({ showHidden: false }));
    expect(names()).toEqual(['src', 'README.md']);
    const before = requests().length;
    await gitChanged();
    expect(requests().slice(before)).toEqual([['/repo']]);
  });
});
