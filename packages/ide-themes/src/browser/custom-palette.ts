/**
 * The custom palettes that the Theme Designer manages.
 *
 * The palettes live in the user preference `arkcode.theme.customPalettes`. Every palette becomes
 * its own workbench theme whose id is the palette id (`arkcode-custom-...`), so each one appears in
 * `Preferences: Color Theme` and survives a reload. Every edit re-registers that palette theme and
 * repaints the workbench, the editor and the Agents app.
 */

import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter } from '@theia/core/lib/common/event';
import { PreferenceChange, PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { Theme } from '@theia/core/lib/common/theme';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MonacoThemeRegistry } from '@theia/monaco/lib/browser/textmate/monaco-theme-registry';
import {
    PALETTE_IDS,
    PALETTE_ROLES,
    PaletteId,
    PaletteRole,
    isPaletteId,
    palettes,
} from '@arkcode/palette';
import { PALETTE_PREFERENCE, resolvePaletteId } from './palette-resolution';
import { IdeTheme, buildThemeJson } from './themes';

/** Preference that stores the custom palettes that the Theme Designer manages. */
export const CUSTOM_PALETTES_PREFERENCE = 'arkcode.theme.customPalettes';

/** Every custom workbench theme id starts with this prefix. */
export const CUSTOM_THEME_ID_PREFIX = 'arkcode-custom-';

/** The user settings key that selects the active color theme. */
const COLOR_THEME_PREFERENCE = 'workbench.colorTheme';

/** The base palette and the resolved colors of one custom palette. */
export interface CustomPalette {
    readonly id: string;
    readonly name: string;
    readonly base: PaletteId;
    readonly colors: Record<PaletteRole, string>;
}

/** Returns a six-digit lowercase hex color, expanding the three-digit form, or `undefined`. */
export function normalizeHexColor(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const text = value.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(text)) {
        return ('#' + text.split('').map(character => character + character).join('')).toLowerCase();
    }
    if (/^[0-9a-fA-F]{6}$/.test(text)) {
        return ('#' + text).toLowerCase();
    }
    return undefined;
}

/** Returns whether a workbench theme id belongs to a custom palette. */
export function isCustomThemeId(id: string): boolean {
    return id.startsWith(CUSTOM_THEME_ID_PREFIX);
}

/** Copies a palette so an editor can change it without touching the stored object. */
export function cloneCustomPalette(palette: CustomPalette): CustomPalette {
    return { id: palette.id, name: palette.name, base: palette.base, colors: { ...palette.colors } };
}

/** Compares two palettes; `undefined` equals only itself. */
export function customPalettesEqual(first: CustomPalette | undefined, second: CustomPalette | undefined): boolean {
    if (first === second) {
        return true;
    }
    if (!first || !second || first.id !== second.id || first.name !== second.name || first.base !== second.base) {
        return false;
    }
    return PALETTE_ROLES.every(role => first.colors[role] === second.colors[role]);
}

/** Compares two palette lists by order and content. */
export function customPaletteListsEqual(first: readonly CustomPalette[], second: readonly CustomPalette[]): boolean {
    return first.length === second.length && first.every((palette, index) => customPalettesEqual(palette, second[index]));
}

let idSequence = 0;

/** Creates a theme id that no palette currently uses. */
function newPaletteId(existing: readonly CustomPalette[]): string {
    const used = new Set(existing.map(palette => palette.id));
    let id: string;
    do {
        id = `${CUSTOM_THEME_ID_PREFIX}${Date.now().toString(36)}${(++idSequence).toString(36)}`;
    } while (used.has(id));
    return id;
}

/** Picks the first free `Custom <n>` name. */
function nextPaletteName(existing: readonly CustomPalette[]): string {
    const used = new Set(existing.map(palette => palette.name.trim().toLowerCase()));
    for (let index = 1; ; index++) {
        const name = `Custom ${index}`;
        if (!used.has(name.toLowerCase())) {
            return name;
        }
    }
}

/** Reads a stored palette list, skipping malformed entries and repairing missing colors. */
export function parseCustomPalettes(value: unknown): CustomPalette[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const result: CustomPalette[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            continue;
        }
        const raw = item as Record<string, unknown>;
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        if (!isCustomThemeId(id) || id.length > 100 || seen.has(id)) {
            continue;
        }
        if (!isPaletteId(raw.base)) {
            continue;
        }
        const base = raw.base;
        const baseColors = palettes[base].colors;
        const rawColors = raw.colors && typeof raw.colors === 'object' && !Array.isArray(raw.colors)
            ? raw.colors as Record<string, unknown>
            : {};
        const colors = {} as Record<PaletteRole, string>;
        for (const role of PALETTE_ROLES) {
            colors[role] = normalizeHexColor(rawColors[role]) ?? baseColors[role];
        }
        const name = typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim()
            : nextPaletteName(result);
        seen.add(id);
        result.push({ id, name, base, colors });
    }
    return result;
}

/** Serializes the palette list for the preference. */
export function serializeCustomPalettes(palettesToStore: readonly CustomPalette[]): CustomPalette[] {
    return palettesToStore.map(cloneCustomPalette);
}

/**
 * Stores the custom palettes, registers one workbench theme per palette and applies edits live.
 *
 * `savePalette()` and `createPalette()` re-register the affected palette theme synchronously, so
 * the editor, the workbench CSS variables and the Agents app repaint in the same frame as a color
 * picker drags. The preference write is debounced because a drag emits many input events;
 * `flush()` writes a pending list when the designer window closes.
 */
@injectable()
export class CustomPaletteService implements FrontendApplicationContribution {
    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(MonacoThemeRegistry)
    protected readonly monacoThemeRegistry: MonacoThemeRegistry;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    protected palettes: CustomPalette[] = [];
    protected selectedId: string | undefined;
    protected readonly registrations = new Map<string, Disposable>();
    protected pendingSave: CustomPalette[] | undefined;
    protected saveTimer: ReturnType<typeof setTimeout> | undefined;
    protected writing = false;

    onStart(): void {
        this.preferenceService.onPreferenceChanged((event: PreferenceChange) => {
            if (event.preferenceName === CUSTOM_PALETTES_PREFERENCE) {
                this.readPreference();
            }
        });
        void this.preferenceService.ready.then(() => this.restore());
    }

    /** All saved custom palettes, in display order. */
    get allPalettes(): readonly CustomPalette[] {
        return this.palettes;
    }

    /** Id of the custom palette selected in the designer. */
    get selectedPaletteId(): string | undefined {
        return this.selectedId;
    }

    /** Returns the custom palette with the given theme id, if it exists. */
    paletteForTheme(themeId: string): CustomPalette | undefined {
        return this.palettes.find(palette => palette.id === themeId);
    }

    /** Returns the selected palette, or `undefined` when no palette is selected. */
    selectedPalette(): CustomPalette | undefined {
        const found = this.palettes.find(palette => palette.id === this.selectedId) ?? this.palettes[0];
        return found ? cloneCustomPalette(found) : undefined;
    }

    /**
     * Prepares the designer window: selects the active custom palette when there is one, and
     * creates a first palette from the current theme palette when the list is still empty. The
     * first palette is registered and saved, but it is not activated until the user edits it.
     */
    prepare(): CustomPalette | undefined {
        if (this.palettes.length === 0) {
            const palette = this.makePalette(this.resolveCurrentBase());
            this.palettes.push(palette);
            this.selectedId = palette.id;
            this.registerTheme(palette);
            this.scheduleSave();
            this.onDidChangeEmitter.fire();
            return cloneCustomPalette(palette);
        }
        const activeId = this.themeService.getCurrentTheme().id;
        if (this.palettes.some(palette => palette.id === activeId)) {
            this.selectedId = activeId;
        } else if (!this.selectedId || !this.palettes.some(palette => palette.id === this.selectedId)) {
            this.selectedId = this.palettes[0].id;
        }
        return this.selectedPalette();
    }

    /** Creates a palette from a base palette, registers it and activates it live. */
    createPalette(base: PaletteId = this.resolveCurrentBase()): CustomPalette {
        const palette = this.makePalette(base);
        this.palettes.push(palette);
        this.selectedId = palette.id;
        this.registerTheme(palette);
        this.themeService.setCurrentTheme(palette.id, true);
        this.scheduleSave();
        this.onDidChangeEmitter.fire();
        return cloneCustomPalette(palette);
    }

    /**
     * Updates one palette. A color or base edit activates its theme, so the change previews live
     * even when the palette was not the active theme; a rename keeps the current theme unless the
     * renamed palette is already active.
     */
    savePalette(palette: CustomPalette, activate: boolean): CustomPalette {
        const index = this.palettes.findIndex(candidate => candidate.id === palette.id);
        if (index < 0) {
            return this.createPalette(palette.base);
        }
        const normalized: CustomPalette = {
            id: palette.id,
            name: palette.name.trim() || nextPaletteName(this.palettes.filter(candidate => candidate.id !== palette.id)),
            base: palette.base,
            colors: { ...palette.colors },
        };
        this.palettes[index] = normalized;
        this.selectedId = normalized.id;
        this.registerTheme(normalized);
        if (activate || this.themeService.getCurrentTheme().id === normalized.id) {
            this.themeService.setCurrentTheme(normalized.id, true);
        }
        this.scheduleSave();
        this.onDidChangeEmitter.fire();
        return cloneCustomPalette(normalized);
    }

    /** Selects and activates an existing palette. */
    selectPalette(id: string): CustomPalette | undefined {
        const found = this.palettes.find(palette => palette.id === id);
        if (!found) {
            return undefined;
        }
        if (!this.registrations.has(id)) {
            this.registerTheme(found);
        }
        this.selectedId = id;
        this.themeService.setCurrentTheme(id, true);
        this.onDidChangeEmitter.fire();
        return cloneCustomPalette(found);
    }

    /** Removes a palette and its workbench theme, and activates a fallback when it was active. */
    deletePalette(id: string): CustomPalette | undefined {
        const index = this.palettes.findIndex(palette => palette.id === id);
        if (index < 0) {
            return undefined;
        }
        const wasActive = this.themeService.getCurrentTheme().id === id
            || this.preferenceService.get<string>(COLOR_THEME_PREFERENCE) === id;
        const [removed] = this.palettes.splice(index, 1);
        const registration = this.registrations.get(id);
        this.registrations.delete(id);
        registration?.dispose();
        const next = this.palettes[Math.min(index, this.palettes.length - 1)];
        this.selectedId = next?.id;
        if (wasActive) {
            const fallback = next?.id ?? palettes[removed.base].id;
            this.themeService.setCurrentTheme(fallback, true);
        }
        this.scheduleSave();
        this.onDidChangeEmitter.fire();
        return next ? cloneCustomPalette(next) : undefined;
    }

    /** Writes a pending palette list to the user settings right away. */
    async flush(): Promise<void> {
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        const pending = this.pendingSave;
        if (!pending) {
            return;
        }
        this.pendingSave = undefined;
        this.writing = true;
        try {
            await this.preferenceService.set(
                CUSTOM_PALETTES_PREFERENCE,
                serializeCustomPalettes(pending),
                PreferenceScope.User
            );
        } finally {
            this.writing = false;
        }
    }

    /** Builds a new palette from a base palette and registers its theme. */
    protected makePalette(base: PaletteId): CustomPalette {
        return {
            id: newPaletteId(this.palettes),
            name: nextPaletteName(this.palettes),
            base,
            colors: { ...palettes[base].colors },
        };
    }

    /** Resolves the base palette that the current workbench theme uses. */
    protected resolveCurrentBase(): PaletteId {
        const theme = this.themeService.getCurrentTheme();
        const map = this.preferenceService.get<Record<string, unknown>>(PALETTE_PREFERENCE, {});
        return resolvePaletteId(
            theme ? { id: theme.id, label: theme.label, type: theme.type } : { id: '', type: 'dark' },
            map
        );
    }

    /** Registers or refreshes the workbench theme of one palette. */
    protected registerTheme(palette: CustomPalette): void {
        const base = palettes[palette.base];
        const ideTheme: IdeTheme = {
            id: palette.id,
            label: palette.name,
            type: base.group,
            description: `Custom palette based on ${base.label}`,
            palette: palette.colors,
        };
        const json = buildThemeJson(ideTheme);
        const uiTheme = base.group === 'light' ? 'vs' : 'vs-dark';
        const data = this.monacoThemeRegistry.register(json, undefined, palette.id, uiTheme);
        const theme: Theme = {
            id: palette.id,
            label: palette.name,
            description: ideTheme.description,
            type: base.group,
            editorTheme: data.name,
        };
        // The disposable deletes the theme entry by id. An update overwrites the same id in the
        // theme service, so the previous handle stays un-disposed on purpose: disposing it later
        // would delete the fresh entry. The latest handle is disposed when the palette is deleted.
        this.registrations.set(palette.id, this.themeService.register(theme));
    }

    /** Restores the saved palettes when the preference service is ready. */
    protected restore(): void {
        const stored = parseCustomPalettes(this.preferenceService.get<unknown>(CUSTOM_PALETTES_PREFERENCE));
        this.palettes = stored;
        for (const palette of stored) {
            this.registerTheme(palette);
        }
        const activeId = this.themeService.getCurrentTheme().id;
        this.selectedId = stored.find(palette => palette.id === activeId)?.id ?? stored[0]?.id;
        this.onDidChangeEmitter.fire();
    }

    /** Reads an external edit of the preference, such as a change in settings.json. */
    protected readPreference(): void {
        if (this.writing) {
            return;
        }
        const stored = parseCustomPalettes(this.preferenceService.get<unknown>(CUSTOM_PALETTES_PREFERENCE));
        if (customPaletteListsEqual(stored, this.palettes)) {
            return;
        }
        const activeBefore = this.themeService.getCurrentTheme().id;
        for (const [id, registration] of [...this.registrations]) {
            if (!stored.some(palette => palette.id === id)) {
                this.registrations.delete(id);
                registration.dispose();
            }
        }
        this.palettes = stored;
        for (const palette of stored) {
            this.registerTheme(palette);
        }
        if (isCustomThemeId(activeBefore) && !stored.some(palette => palette.id === activeBefore)) {
            this.themeService.setCurrentTheme(stored[0]?.id ?? this.themeService.defaultTheme.id, true);
        }
        if (!this.selectedId || !stored.some(palette => palette.id === this.selectedId)) {
            this.selectedId = stored[0]?.id;
        }
        this.onDidChangeEmitter.fire();
    }

    protected scheduleSave(): void {
        this.pendingSave = serializeCustomPalettes(this.palettes);
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush();
        }, 250);
    }
}

/** The palette ids that the Theme Designer offers as a starting point. */
export const BASE_PALETTE_IDS: readonly PaletteId[] = PALETTE_IDS;
