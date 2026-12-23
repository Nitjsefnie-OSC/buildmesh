import { useLayoutEffect, type RefObject } from 'react';
import { fitPanelToBounds, type PanelFit } from '../lib/overlayLayout';
import { clippingAncestors, enterTopLayer, isOutOfView, setClippedAway } from '../lib/topLayer';

export interface UseAnchoredPositionOptions {
  align?: 'start' | 'end';
  gap?: number;
  margin?: number;
  topLayer?: boolean;
  minWidth?: number;
}

export function useAnchoredPosition(
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  open: boolean,
  { align = 'start', gap = 4, margin = 4, topLayer = false, minWidth }: UseAnchoredPositionOptions = {},
): void {
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    if (topLayer) enterTopLayer(menu);
    const clips = clippingAncestors(trigger);
    const ownMaxHeight = menu.style.maxHeight;
    let heightCap = Infinity;
    let side: PanelFit['side'] | undefined;
    let frame: number | null = null;

    const readHeightCap = () => {
      menu.style.maxHeight = ownMaxHeight;
      heightCap = parseFloat(window.getComputedStyle(menu).maxHeight) || Infinity;
    };

    const position = () => {
      frame = null;
      const triggerRect = trigger.getBoundingClientRect();
      if (side && triggerRect.width === 0 && triggerRect.height === 0) return;
      if (isOutOfView(triggerRect, clips)) {
        setClippedAway(menu, true);
        return;
      }
      if (minWidth !== undefined) menu.style.width = `${Math.max(triggerRect.width, minWidth)}px`;

      const width = menu.offsetWidth;
      const height = Math.min(menu.scrollHeight + menu.offsetHeight - menu.clientHeight, heightCap);
      const start = triggerRect.left;
      const end = triggerRect.right - width;
      const fit = fitPanelToBounds({
        size: { width, height },
        preferred: { left: align === 'end' ? end : start, top: triggerRect.bottom + gap },
        alternate: { left: align === 'end' ? start : end, bottom: triggerRect.top - gap },
        bounds: { width: window.innerWidth, height: window.innerHeight },
        margin,
        keepSide: side,
      });
      side = fit.side;

      setClippedAway(menu, false);
      menu.style.left = `${fit.left}px`;
      menu.style.top = `${fit.top}px`;
      menu.style.maxHeight = `${Math.min(fit.maxHeight, heightCap)}px`;
    };

    const schedulePosition = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(position);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      schedulePosition();
    };
    const onResize = () => {
      readHeightCap();
      schedulePosition();
    };

    readHeightCap();
    position();
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);

    const Observer = typeof ResizeObserver === 'undefined' ? null : ResizeObserver;
    const observer = Observer ? new Observer(schedulePosition) : null;
    observer?.observe(trigger);
    observer?.observe(menu);
    for (const child of Array.from(menu.children)) observer?.observe(child);

    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      setClippedAway(menu, false);
      menu.style.maxHeight = ownMaxHeight;
    };
  }, [align, gap, margin, menuRef, minWidth, open, topLayer, triggerRef]);
}
