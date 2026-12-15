import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";

export function TerminalFindBar({ query, noMatch, onChange, onNext, onPrev, onClose }: {
  query: string;
  noMatch: boolean;
  onChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return <div
    className="terminal-find-bar"
    role="search"
    aria-label="Find in terminal"
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }}
  >
    <input
      ref={inputRef}
      className="terminal-find-input"
      type="text"
      aria-label="Find in terminal"
      placeholder="Find in terminal"
      value={query}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          if (event.shiftKey) onPrev();
          else onNext();
        } else if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    />
    {noMatch && <span className="terminal-find-status" role="status">No matches</span>}
    <button type="button" className="terminal-find-button" aria-label="Previous match" title="Previous match (Shift+Enter)" onClick={onPrev}><ChevronUp size={14} /></button>
    <button type="button" className="terminal-find-button" aria-label="Next match" title="Next match (Enter)" onClick={onNext}><ChevronDown size={14} /></button>
    <button type="button" className="terminal-find-button" aria-label="Close find bar" title="Close (Escape)" onClick={onClose}><X size={14} /></button>
  </div>;
}
