import { expect } from 'vitest';

export const SURFACE_HOVER = 'hover:bg-bg-card-hover';

export const classesOf = (element: Element) => (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

export const hoverFills = (element: Element) => classesOf(element).filter(name => name.startsWith('hover:bg-'));

export function expectSurfaceHover(control: Element, fill = SURFACE_HOVER) {
  const classes = classesOf(control);
  const label = control.getAttribute('aria-label') ?? control.textContent ?? '';
  expect(hoverFills(control), label).toEqual([fill]);
  expect(classes.some(name => name === 'text-text-primary' || name === 'hover:text-text-primary'), `${label}: primary text on hover`).toBe(true);
  if (classes.some(name => name.startsWith('disabled:opacity-'))) {
    expect(classes.some(name => name.startsWith('disabled:hover:bg-')), `${label}: no hover fill while disabled`).toBe(true);
  }
}
