import { create } from 'zustand';
import type { NodeRevert } from '../types/generated/NodeRevert';

export interface ShownRevert {
  path: string;
  place: string | null;
  revert: NodeRevert;
}

interface NodeRevertState {
  last: Readonly<Record<number, ShownRevert>>;
  show: (nodeId: number, shown: ShownRevert) => void;
  clear: (nodeId: number, shown: ShownRevert) => void;
}

export const useNodeRevertStore = create<NodeRevertState>((set) => ({
  last: {},
  show: (nodeId, shown) => set(({ last }) => ({ last: { ...last, [nodeId]: shown } })),
  clear: (nodeId, shown) => set((state) => {
    if (state.last[nodeId] !== shown) return state;
    const { [nodeId]: _cleared, ...last } = state.last;
    return { last };
  }),
}));
