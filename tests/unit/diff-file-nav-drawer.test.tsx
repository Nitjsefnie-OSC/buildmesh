import type { ComponentProps } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DiffFileNavDrawer } from '../../src/components/AgentNodeView/DiffFileNavDrawer';
import type { GitStatus } from '../../src/lib/tauri/git';

function makeFiles(count: number): GitStatus[] {
  return Array.from({ length: count }, (_unused, index) => ({
    path: `src/file-${index}.ts`,
    status: 'modified',
    additions: index,
    deletions: 1,
  }));
}

function renderDrawer(files: GitStatus[], props: Partial<ComponentProps<typeof DiffFileNavDrawer>> = {}) {
  render(
    <DiffFileNavDrawer
      files={files}
      visibleFiles={files}
      windowNote={null}
      error={null}
      currentFilePath=""
      onSelectFile={() => {}}
      query=""
      onQueryChange={() => {}}
      {...props}
    />,
  );
}

describe('DiffFileNavDrawer (#2929)', () => {
  it('lists the changed files with their badge and line counts', async () => {
    const files: GitStatus[] = [
      { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'README.md', status: 'added', additions: 7, deletions: 0 },
    ];
    renderDrawer(files, { currentFilePath: 'src/app.ts' });

    const rows = await screen.findAllByTestId('diff-file-nav-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-path')).toBe('src/app.ts');
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    expect(rows[1].getAttribute('aria-current')).toBeNull();
    expect(rows[1].textContent).toContain('+7');
  });

  it('labels untracked, binary and symlink files', async () => {
    const files: GitStatus[] = [
      { path: 'loose.md', status: 'untracked', additions: 3, deletions: 0 },
      { path: 'logo.png', status: 'untracked', additions: 0, deletions: 0, binary: true },
      { path: 'latest', status: 'modified', additions: 1, deletions: 1, symlink: true },
    ];
    renderDrawer(files);

    const rows = await screen.findAllByTestId('diff-file-nav-row');
    expect(rows.map((row) => row.textContent)).toEqual([
      '?loose.md+3', '?logo.pngbinary', 'Mlatestsymlink',
    ]);
  });

  it('calls back with the clicked path', async () => {
    const onSelectFile = vi.fn();
    const files: GitStatus[] = [
      { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 0 },
    ];
    renderDrawer(files, { onSelectFile });

    fireEvent.click(await screen.findByTestId('diff-file-nav-row'));
    expect(onSelectFile).toHaveBeenCalledWith('src/app.ts');
  });

  it('renders a bounded DOM for a 20k-file changeset', async () => {
    renderDrawer(makeFiles(20_000));

    await waitFor(() => {
      expect(screen.getAllByTestId('diff-file-nav-row').length).toBeGreaterThan(0);
    });

    const rows = screen.getAllByTestId('diff-file-nav-row');
    expect(rows.length).toBeLessThan(100);
    expect(screen.getByTestId('changed-file-list-window-status').textContent).toMatch(
      /^Showing 1–\d+ of 20000 files$/,
    );
    expect(
      screen.getByTestId('changed-file-list-spacer').style.height,
    ).toBe(`${20_000 * 26}px`);
  });

  it('discloses the data window and keeps the DOM bounded for a truncated changeset', async () => {
    renderDrawer(makeFiles(1_000), { windowNote: 'Showing 1000 of 20000' });

    await waitFor(() => {
      expect(screen.getAllByTestId('diff-file-nav-row').length).toBeGreaterThan(0);
    });

    expect(screen.getAllByTestId('diff-file-nav-row').length).toBeLessThan(100);
    expect(screen.getByText('Showing 1000 of 20000')).toBeTruthy();
    expect(screen.getByTestId('changed-file-list-window-status').textContent).toMatch(
      /^Showing 1–\d+ of 1000 files$/,
    );
  });
});
