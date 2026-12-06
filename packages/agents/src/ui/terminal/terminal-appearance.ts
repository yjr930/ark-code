export interface TerminalAppearance {
    fontFamily: string;
    fontSize: number;
}

/**
 * Default terminal font.
 *
 * The family must be a concrete font stack: xterm measures glyphs through the font string of
 * the rendered text, where CSS variables and `var(...)` do not resolve.
 */
export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearance = Object.freeze({
    fontFamily: 'Consolas, "Cascadia Mono", "SFMono-Regular", "Liberation Mono", monospace',
    fontSize: 14
});

/**
 * Font settings shipped by earlier builds.
 *
 * A stored appearance that still matches one of these was never chosen by the user, so it is
 * replaced with the current default instead of keeping the old look.
 */
const LEGACY_DEFAULTS: readonly TerminalAppearance[] = Object.freeze([
    Object.freeze({ fontFamily: 'var(--arkcode-agents-mono-family), Consolas, monospace', fontSize: 13 }),
    Object.freeze({ fontFamily: 'ui-monospace, "Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace', fontSize: 13 })
]);

export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 30;

export function normalizeAppearance(value: unknown): TerminalAppearance {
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
    const legacy = LEGACY_DEFAULTS.some(entry => entry.fontFamily === fontFamily && entry.fontSize === fontSize);
    return legacy ? { ...DEFAULT_TERMINAL_APPEARANCE } : { fontFamily, fontSize };
}
