import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useFlyoutPosition } from '../../src/hooks/useFlyoutPosition';
import { clippingAncestors, setClippedAway } from '../../src/lib/topLayer';

let rowTop = 150;

beforeEach(() => {
  rowTop = 150;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'BUTTON' ? new DOMRect(10, rowTop, 180, 20) : new DOMRect(0, 100, 200, 300);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Host() {
  const row = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useFlyoutPosition({ panelRef: panel, getAnchor: () => row.current });
  return (
    <div data-testid="menu" style={{ position: 'fixed', overflowY: 'auto' }}>
      <button ref={row}>row</button>
      <div ref={panel} data-testid="flyout" />
    </div>
  );
}

const nextFrame = () => act(() => new Promise((resolve) => { requestAnimationFrame(() => resolve(undefined)); }));
const isHidden = () => screen.getByTestId('flyout').style.clipPath === 'inset(100%)'
  && screen.getByTestId('flyout').hasAttribute('data-clipped-away');

it('hides while its row is scrolled out of the parent menu and returns with it', async () => {
  render(<Host />);
  expect(isHidden()).toBe(false);
  rowTop = 40;
  fireEvent.scroll(screen.getByTestId('menu'));
  await nextFrame();
  expect(isHidden()).toBe(true);
  rowTop = 200;
  fireEvent.scroll(screen.getByTestId('menu'));
  await nextFrame();
  expect(isHidden()).toBe(false);
  expect(screen.getByTestId('flyout').style.top).toBe('200px');
});

it('hides with a parent menu that is clipped away and returns with it', async () => {
  render(<Host />);
  const menu = screen.getByTestId('menu');
  setClippedAway(menu, true);
  fireEvent.scroll(document);
  await nextFrame();
  expect(isHidden()).toBe(true);
  setClippedAway(menu, false);
  fireEvent.scroll(document);
  await nextFrame();
  expect(isHidden()).toBe(false);
});

it('does not count scroll areas outside a fixed panel as clipping its rows', () => {
  render(
    <div style={{ overflowY: 'auto' }}>
      <div data-testid="panel" style={{ position: 'fixed', overflowY: 'auto' }}><button>nested</button></div>
    </div>,
  );
  expect(clippingAncestors(screen.getByText('nested'))).toEqual([screen.getByTestId('panel')]);
});
