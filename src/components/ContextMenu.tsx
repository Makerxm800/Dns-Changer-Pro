import React, { useEffect, useRef } from 'react';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

interface ContextMenuProps {
  menu: ContextMenuState | null;
  isLight: boolean;
  onClose: () => void;
}

const MENU_WIDTH = 216;

/**
 * Small themed right-click menu: fixed position (clamped to the viewport),
 * closes on click-away / Esc / scroll / resize, arrow keys move between items.
 */
export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, isLight, onClose }) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const buttons = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
        );
        if (buttons.length === 0) return;
        const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          e.key === 'ArrowDown'
            ? buttons[(idx + 1) % buttons.length]
            : buttons[(idx - 1 + buttons.length) % buttons.length];
        next.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    // Focus the first item so keyboard users land inside the menu.
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const estimatedHeight = menu.items.length * 36 + 12;
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - estimatedHeight - 8));

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid="context-menu"
      style={{ left, top, width: MENU_WIDTH }}
      className={`animate-context-pop fixed z-[90] rounded-2xl border p-1.5 shadow-2xl backdrop-blur-xl ${
        isLight
          ? 'bg-white/95 border-slate-200 text-slate-800 shadow-slate-900/15'
          : 'bg-slate-900/95 border-slate-700/70 text-slate-100 shadow-black/50'
      }`}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
          className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
            item.danger
              ? 'text-rose-400 hover:bg-rose-500/15'
              : isLight
                ? 'hover:bg-sky-500/10 hover:text-sky-700'
                : 'hover:bg-sky-500/15 hover:text-sky-300'
          }`}
        >
          {item.icon && <span className="shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5">{item.icon}</span>}
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
};

/** Helper: build an onContextMenu handler that opens `items` at the cursor. */
export function openContextMenu(
  setMenu: (menu: ContextMenuState) => void,
  items: ContextMenuItem[]
) {
  return (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };
}
