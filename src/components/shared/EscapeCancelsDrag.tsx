import { useDndContext } from '@dnd-kit/core';
import { useEscapeKey } from '../../hooks/useEscapeKey';

export function EscapeCancelsDrag() {
  const { active } = useDndContext();
  useEscapeKey(() => {}, active !== null);
  return null;
}
