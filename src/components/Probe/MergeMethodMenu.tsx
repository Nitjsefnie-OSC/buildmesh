import { useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPosition } from '../../hooks/useAnchoredPosition';
import { useAriaMenu } from '../../hooks/useAriaMenu';

export function MergeMethodMenu<T extends string>({ label, methods, anchorRef, dropdownKey, onSelect, onClose }: {
  label: string;
  methods: readonly { value: T; label: string }[];
  anchorRef: RefObject<HTMLElement | null>;
  dropdownKey: string;
  onSelect: (method: T) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  useAnchoredPosition(anchorRef, menuRef, true, { align: 'end' });
  useAriaMenu({
    rootRef: menuRef,
    activeIndex,
    setActiveIndex,
    onClose: () => { onClose(); anchorRef.current?.focus(); },
  });
  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      data-dropdown-for={dropdownKey}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      className="fixed left-0 top-0 z-[100] min-w-[160px] overflow-y-auto rounded-md border border-border-default bg-bg-overlay py-1 shadow-md"
    >
      {methods.map((method, index) => (
        <button
          key={method.value}
          type="button"
          role="menuitem"
          tabIndex={activeIndex === index ? 0 : -1}
          onMouseEnter={(event) => event.currentTarget.focus()}
          onFocus={() => setActiveIndex(index)}
          onClick={() => onSelect(method.value)}
          className="w-full px-3 py-1.5 text-left text-micro text-text-primary focus:bg-bg-selection focus:outline-none"
        >
          {method.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
