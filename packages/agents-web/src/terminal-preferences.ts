export type RightClickBehavior = "menu" | "paste" | "copyPaste" | "none";
export type PasteConfirmation = "multiline" | "always" | "off";

export type TerminalAppearance = {
  fontFamily: string;
  fontSize: number;
  zoom: number;
  copyOnSelection: boolean;
  rightClickBehavior: RightClickBehavior;
  pasteConfirmation: PasteConfirmation;
};

export type TerminalAppearanceInput = Partial<TerminalAppearance> & Pick<TerminalAppearance, "fontFamily" | "fontSize">;

export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearance = Object.freeze({
  fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  fontSize: 14,
  zoom: 100,
  copyOnSelection: false,
  rightClickBehavior: "menu",
  pasteConfirmation: "multiline",
});

const legacyDefaultFontFamily = '"JetBrains Mono", "SFMono-Regular", Consolas, "Sarasa Mono SC", "Noto Sans Mono CJK SC", "Microsoft YaHei", "PingFang SC", monospace';
const storageKey = "arkcode-terminal-appearance";
const changeEvent = "arkcode-terminal-appearance-change";
let fallback: TerminalAppearance = { ...DEFAULT_TERMINAL_APPEARANCE };
let useFallback = false;

/** Rounds the scaled font size and limits the rendered size to the supported terminal range. */
export function effectiveFontSize(fontSize: number, zoom: number): number {
  if (!Number.isFinite(fontSize) || !Number.isFinite(zoom)) return DEFAULT_TERMINAL_APPEARANCE.fontSize;
  return Math.min(30, Math.max(10, Math.round(fontSize * zoom / 100)));
}

function normalizeRightClickBehavior(value: unknown): RightClickBehavior {
  return value === "menu" || value === "paste" || value === "copyPaste" || value === "none" ? value : DEFAULT_TERMINAL_APPEARANCE.rightClickBehavior;
}

function normalizePasteConfirmation(value: unknown): PasteConfirmation {
  return value === "multiline" || value === "always" || value === "off" ? value : DEFAULT_TERMINAL_APPEARANCE.pasteConfirmation;
}

function normalizeAppearance(value: unknown): TerminalAppearance {
  const appearance = value && typeof value === "object" ? value as Partial<TerminalAppearance> : {};
  const fontFamily = typeof appearance.fontFamily === "string" && appearance.fontFamily.trim() ? appearance.fontFamily : DEFAULT_TERMINAL_APPEARANCE.fontFamily;
  const fontSize = typeof appearance.fontSize === "number" && Number.isInteger(appearance.fontSize) && appearance.fontSize >= 10 && appearance.fontSize <= 30
    ? appearance.fontSize
    : DEFAULT_TERMINAL_APPEARANCE.fontSize;
  const zoom = typeof appearance.zoom === "number" && Number.isInteger(appearance.zoom) && appearance.zoom >= 50 && appearance.zoom <= 200
    ? appearance.zoom
    : DEFAULT_TERMINAL_APPEARANCE.zoom;
  return {
    fontFamily: fontFamily === legacyDefaultFontFamily ? DEFAULT_TERMINAL_APPEARANCE.fontFamily : fontFamily,
    fontSize,
    zoom,
    copyOnSelection: typeof appearance.copyOnSelection === "boolean" ? appearance.copyOnSelection : DEFAULT_TERMINAL_APPEARANCE.copyOnSelection,
    rightClickBehavior: normalizeRightClickBehavior(appearance.rightClickBehavior),
    pasteConfirmation: normalizePasteConfirmation(appearance.pasteConfirmation),
  };
}

function parseAppearance(value: string | null): TerminalAppearance {
  try { return normalizeAppearance(value ? JSON.parse(value) : null); }
  catch { return { ...DEFAULT_TERMINAL_APPEARANCE }; }
}

export function readTerminalAppearance(): TerminalAppearance {
  if (typeof window === "undefined" || useFallback) return { ...fallback };
  try { fallback = parseAppearance(window.localStorage.getItem(storageKey)); }
  catch { useFallback = true; }
  return { ...fallback };
}

export function saveTerminalAppearance(appearance: TerminalAppearanceInput): TerminalAppearance {
  fallback = normalizeAppearance(appearance);
  if (typeof window !== "undefined") {
    try { window.localStorage.setItem(storageKey, JSON.stringify(fallback)); useFallback = false; }
    catch { useFallback = true; }
    window.dispatchEvent(new CustomEvent<TerminalAppearance>(changeEvent, { detail: { ...fallback } }));
  }
  return { ...fallback };
}

export function subscribeTerminalAppearance(callback: (appearance: TerminalAppearance) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onChange = (event: Event) => { callback(normalizeAppearance((event as CustomEvent<TerminalAppearance>).detail)); };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return;
    try { if (event.storageArea && event.storageArea !== window.localStorage) return; }
    catch { return; }
    fallback = parseAppearance(event.newValue);
    useFallback = false;
    callback({ ...fallback });
  };
  window.addEventListener(changeEvent, onChange);
  window.addEventListener("storage", onStorage);
  return () => { window.removeEventListener(changeEvent, onChange); window.removeEventListener("storage", onStorage); };
}
