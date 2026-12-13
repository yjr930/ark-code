/**
 * Resolves the palette that the Agents app and the app rail paint while a color theme is active.
 *
 * The workbench theme carries the VS Code color keys, which express the editor and the workbench,
 * while the Agents surfaces need the 30 palette roles of `@arkcode/palette`. This module maps a
 * theme to one of those palettes:
 *
 * 1. the theme id names a palette, which covers the five Ark themes;
 * 2. the preference `arkcode.theme.palettes` maps the theme id or the theme label to a palette,
 *    which covers third-party themes, and the preference description names the palette ids so a
 *    user or an AI assistant can add one entry to `settings.json`;
 * 3. otherwise the palette follows the theme type: dark themes use `ark-dark`, light themes use
 *    `snow`.
 *
 * The resolver is pure so the checks in `scripts/check-palette-resolution.mjs` can drive it.
 */

import { PaletteId, isPaletteId } from '@arkcode/palette';

/** The preference that maps a theme id or label to a palette id. */
export const PALETTE_PREFERENCE = 'arkcode.theme.palettes';

/** The parts of a workbench theme that the resolution reads. */
export interface PaletteThemeLike {
    id: string;
    label?: string;
    type: string;
}

/** The palette of a dark theme, used when the theme type names neither light nor dark. */
export const DARK_PALETTE: PaletteId = 'ark-dark';

/** The palette of a light theme. */
export const LIGHT_PALETTE: PaletteId = 'snow';

/** Returns a trimmed string, or an empty string for every other value. */
function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/** Reads a palette id from a preference value, and returns `undefined` for an unknown value. */
function mappedPalette(value: unknown): PaletteId | undefined {
    const id = text(value);
    return isPaletteId(id) ? id : undefined;
}

/**
 * Reads the preference map, trims every key and treats every value that is not a plain object as an
 * empty map. The first entry of a key wins, so a duplicated key cannot change the result.
 */
function entries(map: unknown): Record<string, unknown> {
    if (typeof map !== 'object' || map === null || Array.isArray(map)) {
        return {};
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(map)) {
        const name = key.trim();
        if (name && !(name in result)) {
            result[name] = value;
        }
    }
    return result;
}

/**
 * Resolves the palette of a theme: the theme id, then the preference map by id, then the preference
 * map by label, then the theme type.
 */
export function resolvePaletteId(theme: PaletteThemeLike, map: unknown): PaletteId {
    const id = text(theme.id);
    if (isPaletteId(id)) {
        return id;
    }
    const label = text(theme.label);
    const preference = entries(map);
    if (id) {
        const byId = mappedPalette(preference[id]);
        if (byId) {
            return byId;
        }
    }
    if (label) {
        const byLabel = mappedPalette(preference[label]);
        if (byLabel) {
            return byLabel;
        }
    }
    return isLight(theme.type) ? LIGHT_PALETTE : DARK_PALETTE;
}

/** Returns whether a theme type paints a light surface. */
function isLight(type: string): boolean {
    const value = text(type).toLowerCase();
    return value === 'light' || value === 'hclight';
}
