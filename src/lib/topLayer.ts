export function enterTopLayer(element: HTMLElement): void {
  if (typeof element.showPopover !== 'function' || element.hasAttribute('popover')) return;
  element.setAttribute('popover', 'manual');
  element.showPopover();
}

export function clippingAncestors(element: HTMLElement): HTMLElement[] {
  const clips: HTMLElement[] = [];
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const { overflowX, overflowY, position } = window.getComputedStyle(node);
    if (/auto|scroll|hidden|clip/.test(`${overflowX} ${overflowY}`)) clips.push(node);
    if (position === 'fixed') break;
  }
  return clips;
}

export function isOutOfView(rect: DOMRect, clips: HTMLElement[]): boolean {
  if (rect.width === 0 || rect.height === 0) return false;
  const misses = (area: { top: number; bottom: number; left: number; right: number }) =>
    rect.bottom <= area.top || rect.top >= area.bottom || rect.right <= area.left || rect.left >= area.right;
  return misses({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth })
    || clips.some((clip) => misses(clip.getBoundingClientRect()));
}

export const TOP_LAYER_STYLE = {
  position: 'fixed', margin: 0, top: 0, left: 0, right: 'auto', bottom: 'auto',
} as const;

export const CLIPPED_AWAY_SELECTOR = '[data-clipped-away]';

export function setClippedAway(panel: HTMLElement, clipped: boolean): void {
  panel.toggleAttribute('data-clipped-away', clipped);
  panel.style.clipPath = clipped ? 'inset(100%)' : '';
}
