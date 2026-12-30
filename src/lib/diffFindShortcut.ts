import { isTerminalFocused, isTextInputFocused } from './focusGuard';
import { resolveKeyAction } from '../components/Terminal/terminalKeyAction';
import { isMac } from './platform';

let openOverlay: HTMLElement | null = null;

export function claimDiffFind(overlay: HTMLElement): () => void {
  openOverlay = overlay;
  return () => {
    if (openOverlay === overlay) openOverlay = null;
  };
}

export function diffFindHasKeyboard(): boolean {
  const focused = document.activeElement;
  if (openOverlay === null) return false;
  if (openOverlay.contains(focused)) return true;
  return !isTextInputFocused()
    && !isTerminalFocused()
    && focused?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') == null;
}

export function isDiffFindKey(event: KeyboardEvent, mac = isMac): boolean {
  if (event.altKey || event.isComposing) return false;
  if (resolveKeyAction({ ...keyState(event), isMac: mac }) === 'find') return true;
  return !mac && event.ctrlKey && !event.shiftKey && !event.metaKey && event.key.toLowerCase() === 'f';
}

function keyState({ key, ctrlKey, shiftKey, metaKey }: KeyboardEvent) {
  return { key, ctrlKey, shiftKey, metaKey };
}
