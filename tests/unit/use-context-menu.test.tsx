import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContextMenu } from '../../src/hooks/useContextMenu';
import { useEscapeKey } from '../../src/hooks/useEscapeKey';
import { useSubmenu } from '../../src/hooks/useSubmenu';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Host({ extraItem = false }: { extraItem?: boolean }) {
  const rowRef = useRef<HTMLDivElement>(null);
  const submenu = useSubmenu({ disabled: false, itemCount: 2 });
  const menu = useContextMenu({ surface: 'test', id: 7, returnFocusRef: rowRef, submenu, contentKey: extraItem });
  return (
    <>
      <div ref={rowRef} tabIndex={-1} data-testid="row" onContextMenu={menu.openAt} />
      {menu.isOpen && (
        <div {...menu.menuProps} aria-label="actions">
          <button role="menuitem" disabled>Unavailable</button>
          <div role="presentation">
            <button role="menuitem" aria-haspopup="menu">More</button>
            {submenu.submenuOpen && (
              <div ref={submenu.submenuRef} role="menu" aria-label="more">
                <button role="menuitem">Nested one</button>
                <button role="menuitem">Nested two</button>
              </div>
            )}
          </div>
          <button role="menuitem">Last</button>
          {extraItem && <button role="menuitem">Late</button>}
        </div>
      )}
    </>
  );
}

const item = (name: string) => screen.getByRole('menuitem', { name });
const press = (key: string) => fireEvent.keyDown(document, { key });
const openAt = (clientX: number, clientY: number) => {
  fireEvent.contextMenu(screen.getByTestId('row'), { clientX, clientY });
  return screen.getByRole('menu', { name: 'actions' });
};

function layoutSize(size: () => { width: number; height: number }) {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => size().width);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => size().height);
}

describe('useContextMenu', () => {
  it('opens at the pointer with focus on the first enabled item', () => {
    render(<Host />);
    const menu = openAt(30, 40);
    expect(menu.style.left).toBe('30px');
    expect(menu.style.top).toBe('40px');
    expect(document.activeElement).toBe(item('More'));
  });

  it('keeps the full menu in the viewport while its entrance animation is scaled down', () => {
    layoutSize(() => ({ width: 200, height: 100 }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 0));
    render(<Host />);
    const menu = openAt(window.innerWidth - 1, window.innerHeight - 1);
    expect(menu.style.left).toBe(`${window.innerWidth - 204}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - 104}px`);
  });

  it('ends at the pointer when there is no room after it', () => {
    layoutSize(() => ({ width: 200, height: 100 }));
    render(<Host />);
    const menu = openAt(window.innerWidth - 50, window.innerHeight - 50);
    expect(menu.style.left).toBe(`${window.innerWidth - 250}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - 150}px`);
  });

  it('fits a menu taller than either side of the pointer into the window', () => {
    layoutSize(() => ({ width: 200, height: window.innerHeight - 20 }));
    render(<Host />);
    expect(openAt(10, 300).style.top).toBe('16px');
  });

  it('is placed again when an item arrives after opening', () => {
    let height = 100;
    layoutSize(() => ({ width: 200, height }));
    const view = render(<Host />);
    const menu = openAt(10, window.innerHeight - 104);
    height = 130;
    view.rerender(<Host extraItem />);
    expect(menu.style.top).toBe(`${window.innerHeight - 234}px`);
  });

  it('leaves vertical keys to an open submenu and returns from it with ArrowLeft', () => {
    render(<Host />);
    openAt(10, 10);
    press('ArrowRight');
    expect(document.activeElement).toBe(item('Nested one'));
    press('ArrowDown');
    expect(document.activeElement).toBe(item('Nested one'));
    press('ArrowLeft');
    expect(screen.queryByRole('menuitem', { name: 'Nested one' })).toBeNull();
    expect(document.activeElement).toBe(item('More'));
    press('ArrowDown');
    expect(document.activeElement).toBe(item('Last'));
  });

  it.each([
    ['Escape', () => press('Escape')],
    ['an outside press', () => fireEvent.mouseDown(document.body)],
  ])('closes on %s and returns focus to the row', async (_name, dismiss) => {
    render(<Host />);
    openAt(10, 10);
    dismiss();
    expect(screen.queryByRole('menu', { name: 'actions' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('row')));
  });

  it.each([
    ['the wheel turns outside it', () => fireEvent.wheel(document.body)],
    ['the window resizes', () => fireEvent(window, new Event('resize'))],
    ['the window loses focus', () => fireEvent(window, new Event('blur'))],
  ])('closes when %s', (_name, act) => {
    render(<Host />);
    const menu = openAt(10, 10);
    fireEvent.wheel(menu);
    expect(screen.queryByRole('menu', { name: 'actions' })).not.toBeNull();
    act();
    expect(screen.queryByRole('menu', { name: 'actions' })).toBeNull();
  });

  it('leaves focus on a control pressed outside the menu', async () => {
    render(<><Host /><input aria-label="elsewhere" /></>);
    openAt(10, 10);
    const input = screen.getByLabelText('elsewhere');
    fireEvent.mouseDown(input);
    input.focus();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(input);
  });

  it('moves the one highlight with the pointer', () => {
    render(<Host />);
    openAt(10, 10);
    fireEvent.mouseMove(item('Last'));
    expect(document.activeElement).toBe(item('Last'));
    press('ArrowUp');
    expect(document.activeElement).toBe(item('More'));
  });

  it('keeps focus in an open submenu while the pointer crosses parent rows', () => {
    render(<Host />);
    openAt(10, 10);
    press('ArrowRight');
    const nested = item('Nested one');
    fireEvent.mouseMove(item('More'));
    fireEvent.mouseMove(item('Last'));
    expect(document.activeElement).toBe(nested);
  });

  it('takes Escape before the view underneath', () => {
    const onViewEscape = vi.fn();
    const View = () => { useEscapeKey(onViewEscape); return <Host />; };
    render(<View />);
    openAt(10, 10);
    press('Escape');
    expect(screen.queryByRole('menu', { name: 'actions' })).toBeNull();
    expect(onViewEscape).not.toHaveBeenCalled();
    press('Escape');
    expect(onViewEscape).toHaveBeenCalledOnce();
  });
});
