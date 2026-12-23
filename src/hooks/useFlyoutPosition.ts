import { useLayoutEffect, useRef, type RefObject } from 'react';
import { placeFlyout } from '../lib/flyoutPlacement';
import { CLIPPED_AWAY_SELECTOR, clippingAncestors, enterTopLayer, isOutOfView, setClippedAway } from '../lib/topLayer';

export interface UseFlyoutPositionOptions {
  panelRef: RefObject<HTMLElement | null>;
  getAnchor: () => HTMLElement | null;
  open?: boolean;
  side?: 'left' | 'right';
  overlap?: number;
  contentKey?: unknown;
}

export function useFlyoutPosition({ panelRef, getAnchor, open = true, side = 'right', overlap = 0, contentKey }: UseFlyoutPositionOptions): void {
  const getAnchorRef = useRef(getAnchor);
  getAnchorRef.current = getAnchor;

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    enterTopLayer(panel);

    let frame: number | null = null;
    let clippedAnchor: HTMLElement | null = null;
    let clips: HTMLElement[] = [];
    const place = () => {
      frame = null;
      const anchor = getAnchorRef.current();
      if (!anchor) return;
      if (anchor !== clippedAnchor) {
        clippedAnchor = anchor;
        clips = clippingAncestors(anchor);
      }
      const rect = anchor.getBoundingClientRect();
      const hidden = anchor.closest(CLIPPED_AWAY_SELECTOR) !== null || isOutOfView(rect, clips);
      setClippedAway(panel, hidden);
      if (hidden || (rect.width === 0 && rect.height === 0)) return;
      const { left, top, maxHeight } = placeFlyout(
        { left: rect.left + overlap, right: rect.right - overlap, top: rect.top, bottom: rect.bottom },
        panel.offsetWidth,
        panel.scrollHeight + Math.max(0, panel.offsetHeight - panel.clientHeight),
        window.innerWidth,
        window.innerHeight,
        side,
      );
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.maxHeight = `${maxHeight}px`;
    };
    const schedulePlace = () => {
      if (frame === null) frame = window.requestAnimationFrame(place);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panel.contains(event.target)) return;
      schedulePlace();
    };

    place();
    window.addEventListener('resize', schedulePlace);
    window.addEventListener('scroll', onScroll, true);
    const Observer = typeof ResizeObserver === 'undefined' ? null : ResizeObserver;
    const observer = Observer ? new Observer(schedulePlace) : null;
    observer?.observe(panel);
    for (const child of Array.from(panel.children)) observer?.observe(child);
    return () => {
      window.removeEventListener('resize', schedulePlace);
      window.removeEventListener('scroll', onScroll, true);
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      setClippedAway(panel, false);
    };
  }, [open, overlap, panelRef, side, contentKey]);
}
