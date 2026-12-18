import { Filter } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import type { SessionSearchFilters as SessionSearchFilterValues } from "../types";

export const DEFAULT_SESSION_SEARCH_FILTERS: SessionSearchFilterValues = {
  includeAssistant: true,
  includeUser: true,
  includeSubagent: false,
  includeToolCalls: false,
};

export function SessionSearchFilters({ filters, onChange, className = "" }: {
  filters: SessionSearchFilterValues;
  onChange: (filters: SessionSearchFilterValues) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!open) return;
    const closeOnPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", closeOnPointer);
    document.addEventListener("keydown", closeOnKey, true);
    return () => {
      document.removeEventListener("mousedown", closeOnPointer);
      document.removeEventListener("keydown", closeOnKey, true);
    };
  }, [open]);

  const toggle = (key: keyof SessionSearchFilterValues) => (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...filters, [key]: event.target.checked });
  };

  return <div className={`session-search-filters ${className}`} ref={rootRef}>
    <button type="button" className="session-search-filter-toggle" title="Search filters" aria-label="Search filters" aria-haspopup="true" aria-expanded={open} aria-controls={popoverId} onClick={() => setOpen((value) => !value)}><Filter size={14} /></button>
    {open && <div className="session-search-filter-popover" id={popoverId} role="group" aria-label="Message categories">
      <label className="session-search-filter-option"><input type="checkbox" checked={filters.includeAssistant} onChange={toggle("includeAssistant")} /><span>AI messages</span></label>
      <label className="session-search-filter-option"><input type="checkbox" checked={filters.includeUser} onChange={toggle("includeUser")} /><span>User messages</span></label>
      <label className="session-search-filter-option"><input type="checkbox" checked={filters.includeToolCalls} onChange={toggle("includeToolCalls")} /><span>Tool calls</span></label>
      <label className="session-search-filter-option"><input type="checkbox" checked={filters.includeSubagent} onChange={toggle("includeSubagent")} /><span>Sub-agent</span></label>
    </div>}
  </div>;
}
