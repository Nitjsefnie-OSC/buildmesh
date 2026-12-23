export interface FlyoutPlacement { left: number; top: number; maxHeight: number }

export const MIN_ROOM_BELOW = 120;

const MARGIN = 8;

export function flyoutAnchor(anchor: HTMLElement): HTMLElement {
  return anchor.closest<HTMLElement>('[data-spawn-flyout-row]') ?? anchor;
}

export function placeFlyout(
  row: { left: number; right: number; top: number; bottom: number },
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  side: 'left' | 'right' = 'right',
): FlyoutPlacement {
  const fitsRight = row.right + width <= viewportWidth - MARGIN;
  const fitsLeft = row.left - width >= MARGIN;
  const stacked = !fitsRight && !fitsLeft;
  const opensLeft = side === 'left' ? fitsLeft : fitsLeft && !fitsRight;
  const preferredLeft = opensLeft ? row.left - width : stacked ? row.right - width : row.right;
  const left = Math.max(MARGIN, Math.min(preferredLeft, viewportWidth - width - MARGIN));

  const rowTop = Math.min(Math.max(row.top, MARGIN), viewportHeight - MARGIN);
  const rowBottom = Math.min(Math.max(row.bottom, MARGIN), viewportHeight - MARGIN);
  const belowEdge = stacked ? rowBottom : rowTop;
  const aboveEdge = stacked ? rowTop : rowBottom;
  const roomBelow = viewportHeight - MARGIN - belowEdge;
  const roomAbove = aboveEdge - MARGIN;
  if (height <= roomBelow) return { left, top: belowEdge, maxHeight: roomBelow };
  if (height <= roomAbove) return { left, top: aboveEdge - height, maxHeight: roomAbove };
  if (!stacked) {
    const top = Math.max(MARGIN, viewportHeight - MARGIN - height);
    return { left, top, maxHeight: viewportHeight - MARGIN - top };
  }
  return roomBelow < MIN_ROOM_BELOW && roomAbove > roomBelow
    ? { left, top: MARGIN, maxHeight: roomAbove }
    : { left, top: belowEdge, maxHeight: roomBelow };
}
