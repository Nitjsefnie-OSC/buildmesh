import { useMemo, type ReactNode } from 'react';
import { changedFileKey } from '../../lib/status';
import type { GitStatus } from '../../lib/tauri/git';
import { VirtualRowList } from './VirtualRowList';

export interface ChangedFileListProps<T extends GitStatus> {
  files: T[];
  renderRow: (file: T, index: number) => ReactNode;
  estimatedRowHeight: number;
  className?: string;
  header?: ReactNode;
  selectedPath?: string | null;
  overscan?: number;
  spacerTag?: 'div' | 'ul';
  rowTag?: 'div' | 'li';
  resetKey?: string | number;
}

export function ChangedFileList<T extends GitStatus>({
  files,
  renderRow,
  estimatedRowHeight,
  className,
  header,
  selectedPath,
  overscan,
  spacerTag,
  rowTag,
  resetKey,
}: ChangedFileListProps<T>) {
  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1;
    return files.findIndex((file) => file.path === selectedPath);
  }, [files, selectedPath]);

  return (
    <VirtualRowList
      items={files}
      rowKey={changedFileKey}
      renderRow={renderRow}
      estimatedRowHeight={estimatedRowHeight}
      className={className}
      header={header}
      selectedIndex={selectedIndex}
      selectedKey={selectedPath ?? null}
      overscan={overscan}
      spacerTag={spacerTag}
      rowTag={rowTag}
      resetKey={resetKey}
    />
  );
}
