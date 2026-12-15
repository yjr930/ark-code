import { ClipboardPaste } from "lucide-react";
import { useEffect, useRef } from "react";
import type { TerminalPasteConfirmation } from "../terminal-client";

export function TerminalPasteDialog({ title, request, onCancel, onConfirm }: {
  title: string;
  request: TerminalPasteConfirmation;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  const preview = `${request.preview.join("\n")}${request.lineCount > request.preview.length ? "\n…" : ""}`;
  return <div className="dialog-backdrop terminal-dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
    <div className="dialog-card terminal-dialog-card" role="dialog" aria-modal="true" aria-labelledby="terminal-paste-title">
      <div className="dialog-header no-close">
        <div className="dialog-icon"><ClipboardPaste size={18} /></div>
        <div>
          <h2 id="terminal-paste-title">{title}</h2>
          <p>{request.lineCount === 1 ? "1 line" : `${request.lineCount} lines`} will be pasted into this terminal.</p>
        </div>
      </div>
      <pre className="terminal-paste-preview" aria-label="Paste preview">{preview}</pre>
      <div className="dialog-actions">
        <button ref={cancelRef} type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary-button" onClick={onConfirm}>Paste</button>
      </div>
    </div>
  </div>;
}
