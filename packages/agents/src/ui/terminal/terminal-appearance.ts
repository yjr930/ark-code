export type RightClickBehavior = 'menu' | 'paste' | 'copyPaste' | 'none';
export type PasteConfirmation = 'multiline' | 'always' | 'off';

export interface TerminalAppearance {
    fontFamily: string;
    fontSize: number;
    /** Optional in the public input shape so callers may submit a partial appearance. */
    zoom?: number;
    copyOnSelection?: boolean;
    rightClickBehavior?: RightClickBehavior;
    pasteConfirmation?: PasteConfirmation;
}

/** Appearance with every interaction field resolved to a valid value. */
export interface NormalizedTerminalAppearance extends TerminalAppearance {
    fontFamily: string;
    fontSize: number;
    zoom: number;
    copyOnSelection: boolean;
    rightClickBehavior: RightClickBehavior;
    pasteConfirmation: PasteConfirmation;
}

/**
 * Default terminal font.
 *
 * The family must be a concrete font stack: xterm measures glyphs through the font string of
 * the rendered text, where CSS variables and `var(...)` do not resolve.
 */
export const DEFAULT_TERMINAL_APPEARANCE: Readonly<NormalizedTerminalAppearance> = Object.freeze({
    fontFamily: 'Consolas, "Cascadia Mono", "SFMono-Regular", "Liberation Mono", monospace',
    fontSize: 14,
    zoom: 100,
    copyOnSelection: false,
    rightClickBehavior: 'menu',
    pasteConfirmation: 'multiline'
});

/**
 * Font settings shipped by earlier builds.
 *
 * A stored appearance that still matches one of these was never chosen by the user, so it is
 * replaced with the current default instead of keeping the old look.
 */
const LEGACY_DEFAULTS: ReadonlyArray<Readonly<{ fontFamily: string; fontSize: number }>> = Object.freeze([
    Object.freeze({ fontFamily: 'var(--arkcode-agents-mono-family), Consolas, monospace', fontSize: 13 }),
    Object.freeze({ fontFamily: 'ui-monospace, "Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace', fontSize: 13 })
]);

export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 30;
export const MIN_TERMINAL_ZOOM = 50;
export const MAX_TERMINAL_ZOOM = 200;

const RIGHT_CLICK_BEHAVIORS: readonly RightClickBehavior[] = ['menu', 'paste', 'copyPaste', 'none'];
const PASTE_CONFIRMATIONS: readonly PasteConfirmation[] = ['multiline', 'always', 'off'];

/** Rounds the base font size scaled by the zoom percentage and keeps it within the font limits. */
export function effectiveFontSize(fontSize: number, zoom: number): number {
    const scaled = Math.round(fontSize * zoom / 100);
    return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, scaled));
}

export function normalizeAppearance(value: unknown): NormalizedTerminalAppearance {
    const appearance = typeof value === 'object' && value !== null ? value as Partial<TerminalAppearance> : {};
    const fontFamily = typeof appearance.fontFamily === 'string' && appearance.fontFamily.trim()
        ? appearance.fontFamily.trim()
        : DEFAULT_TERMINAL_APPEARANCE.fontFamily;
    const fontSize = typeof appearance.fontSize === 'number'
        && Number.isFinite(appearance.fontSize)
        && appearance.fontSize >= MIN_TERMINAL_FONT_SIZE
        && appearance.fontSize <= MAX_TERMINAL_FONT_SIZE
        ? Math.round(appearance.fontSize)
        : DEFAULT_TERMINAL_APPEARANCE.fontSize;
    const zoom = typeof appearance.zoom === 'number'
        && Number.isFinite(appearance.zoom)
        && appearance.zoom >= MIN_TERMINAL_ZOOM
        && appearance.zoom <= MAX_TERMINAL_ZOOM
        ? Math.round(appearance.zoom)
        : DEFAULT_TERMINAL_APPEARANCE.zoom;
    const copyOnSelection = typeof appearance.copyOnSelection === 'boolean'
        ? appearance.copyOnSelection
        : DEFAULT_TERMINAL_APPEARANCE.copyOnSelection;
    const rightClickBehavior = typeof appearance.rightClickBehavior === 'string'
        && RIGHT_CLICK_BEHAVIORS.includes(appearance.rightClickBehavior)
        ? appearance.rightClickBehavior
        : DEFAULT_TERMINAL_APPEARANCE.rightClickBehavior;
    const pasteConfirmation = typeof appearance.pasteConfirmation === 'string'
        && PASTE_CONFIRMATIONS.includes(appearance.pasteConfirmation)
        ? appearance.pasteConfirmation
        : DEFAULT_TERMINAL_APPEARANCE.pasteConfirmation;
    const legacy = LEGACY_DEFAULTS.some(entry => entry.fontFamily === fontFamily && entry.fontSize === fontSize);
    if (legacy) {
        return { ...DEFAULT_TERMINAL_APPEARANCE };
    }
    return { fontFamily, fontSize, zoom, copyOnSelection, rightClickBehavior, pasteConfirmation };
}
