import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";

export type TerminalContextMenuEntry =
  | { kind: "separator"; id: string }
  | { kind: "item"; id: string; label: string; shortcut?: string; disabled?: boolean; danger?: boolean; onSelect: () => void };

export function TerminalContextMenu({ x, y, entries, onClose }: {
  x: number;
  y: number;
  entries: TerminalContextMenuEntry[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const enabledIndexes = entries.map((entry, index) => entry.kind === "item" && !entry.disabled ? index : -1).filter((index) => index >= 0);
  const enabledKey = enabledIndexes.join(",");

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const measure = () => {
      const bounds = menu.getBoundingClientRect();
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - bounds.width - margin);
      const maxTop = Math.max(margin, window.innerHeight - bounds.height - margin);
      const left = Math.max(margin, Math.min(x, maxLeft));
      const top = Math.max(margin, Math.min(y, maxTop));
      setPosition((current) => current?.left === left && current.top === top ? current : { left, top });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [x, y, entries.length]);

  useEffect(() => {
    const menu = menuRef.current;
    menu?.focus();
    const first = enabledKey ? Number(enabledKey.split(",")[0]) : -1;
    setActiveIndex(first);
  }, [enabledKey]);

  useEffect(() => {
    const outside = (event: Event) => {
      const menu = menuRef.current;
      if (!menu || menu.contains(event.target as Node)) return;
      onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("contextmenu", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("contextmenu", outside, true);
    };
  }, [onClose]);

  function choose(entry: Extract<TerminalContextMenuEntry, { kind: "item" }>, index: number) {
    if (entry.disabled) return;
    setActiveIndex(index);
    onClose();
    entry.onSelect();
  }

  function move(direction: 1 | -1) {
    if (!enabledIndexes.length) return;
    const positionInEnabled = enabledIndexes.indexOf(activeIndex);
    const nextPosition = positionInEnabled < 0
      ? (direction === 1 ? 0 : enabledIndexes.length - 1)
      : (positionInEnabled + direction + enabledIndexes.length) % enabledIndexes.length;
    const nextIndex = enabledIndexes[nextPosition];
    setActiveIndex(nextIndex);
    itemRefs.current[nextIndex]?.focus();
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      move(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      move(-1);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      const nextIndex = event.key === "Home" ? enabledIndexes[0] : enabledIndexes[enabledIndexes.length - 1];
      if (nextIndex !== undefined) {
        setActiveIndex(nextIndex);
        itemRefs.current[nextIndex]?.focus();
      }
      return;
    }
    if (event.key === "Enter" && document.activeElement === menuRef.current) {
      event.preventDefault();
      event.stopPropagation();
      const entry = entries[activeIndex];
      if (entry?.kind === "item") choose(entry, activeIndex);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  return createPortal(
    <div
      ref={menuRef}
      className="terminal-context-menu"
      role="menu"
      aria-label="Terminal context menu"
      tabIndex={-1}
      style={{ left: position?.left ?? x, top: position?.top ?? y, visibility: position ? "visible" : "hidden" }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {entries.map((entry, index) => entry.kind === "separator"
        ? <div key={entry.id} className="terminal-context-menu-separator" role="separator" />
        : <button
          key={entry.id}
          ref={(node) => { itemRefs.current[index] = node; }}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={entry.disabled}
          className={`terminal-context-menu-item ${activeIndex === index ? "active" : ""} ${entry.danger ? "danger" : ""}`}
          onMouseEnter={() => { if (!entry.disabled) setActiveIndex(index); }}
          onClick={() => choose(entry, index)}
        >
          <span>{entry.label}</span>
          {entry.shortcut && <span className="terminal-menu-shortcut">{entry.shortcut}</span>}
        </button>)}
    </div>,
    document.body,
  );
}
