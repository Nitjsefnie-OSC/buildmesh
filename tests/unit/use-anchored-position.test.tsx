import { afterEach, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useAnchoredPosition } from '../../src/hooks/useAnchoredPosition';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Host() {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useAnchoredPosition(trigger, menu, true);
  return (
    <div data-testid="list" style={{ overflowY: 'auto' }}>
      <button ref={trigger}>open</button>
      {createPortal(<div ref={menu} data-testid="menu" style={{ maxHeight: 400 }}><p>row</p></div>, document.body)}
    </div>
  );
}

const nextFrame = () => act(() => new Promise((resolve) => { requestAnimationFrame(() => resolve(undefined)); }));

function layout(triggerTop: number, height: number) {
  const state = { triggerTop, height };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'BUTTON' ? new DOMRect(10, state.triggerTop, 40, 20) : new DOMRect(0, 100, 200, 600);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(150);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => state.height);
  return state;
}

it('keeps the menu’s own height limit and bounds it to the room that is left', () => {
  layout(120, 900);
  render(<Host />);
  expect(screen.getByTestId('menu').style.maxHeight).toBe('400px');
  expect(screen.getByTestId('menu').style.top).toBe('144px');
});

it('stays above its trigger when its content shrinks', async () => {
  const state = layout(600, 300);
  render(<Host />);
  const menu = screen.getByTestId('menu');
  expect(menu.style.top).toBe('296px');
  state.height = 60;
  fireEvent(window, new Event('resize'));
  await nextFrame();
  expect(menu.style.top).toBe('536px');
});

it('hides while its trigger is scrolled out of the list and comes back with it', async () => {
  const state = layout(600, 100);
  render(<Host />);
  const menu = screen.getByTestId('menu');
  expect(menu.style.clipPath).toBe('');
  state.triggerTop = 40;
  fireEvent.scroll(screen.getByTestId('list'));
  await nextFrame();
  expect(menu.style.clipPath).toBe('inset(100%)');
  state.triggerTop = 300;
  fireEvent.scroll(screen.getByTestId('list'));
  await nextFrame();
  expect(menu.style.clipPath).toBe('');
});
