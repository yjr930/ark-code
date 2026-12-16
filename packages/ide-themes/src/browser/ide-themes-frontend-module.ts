import { CommandContribution } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ColorContribution } from '@theia/core/lib/browser/color-application-contribution';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceChange, PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import { PALETTE_ROLES, kebabRole } from '@arkcode/palette';
import { TitleBarMenuContribution } from '@arkcode/app-bar/lib/browser/title-bar-menu-contribution';
import { CUSTOM_PALETTES_PREFERENCE, CustomPalette, CustomPaletteService } from './custom-palette';
import { PALETTE_PREFERENCE, resolvePaletteId } from './palette-resolution';
import { SelectionColorContribution } from './selection-colors';
import { IDE_THEMES, buildThemeJson } from './themes';
import { ThemeDesignerContribution } from './theme-designer-contribution';
import '../../src/browser/style/theme-designer.css';
import '../../src/browser/style/workbench-elements.css';

/**
 * Ids of the themes that Theia registers on its own. The Ark palettes and the palettes of the Theme
 * Designer replace them, because a built-in Theia theme paints the stock colors while the Agents
 * surfaces and the app rail keep the Ark palette of the same appearance, which mixes two color sets.
 */
const THEIA_BUILTIN_THEME_IDS = ['dark', 'light', 'hc-theia', 'hc-theia-light'];

/**
 * Registers the Ark Code color themes with the workbench theme service and with Monaco.
 *
 * `MonacoThemingService.registerParsedTheme` registers the workbench theme (so the theme appears in
 * `Preferences: Color Theme` and drives the `--theia-*` CSS variables) and the Monaco token theme
 * (so the editor shows the syntax colors).
 */
@injectable()
export class IdeThemesContribution implements FrontendApplicationContribution {

    @inject(MonacoThemingService)
    protected readonly monacoThemingService: MonacoThemingService;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    protected registered = false;

    initialize(): void {
        if (this.registered) {
            return;
        }
        for (const theme of IDE_THEMES) {
            this.monacoThemingService.registerParsedTheme({
                id: theme.id,
                label: theme.label,
                description: theme.description,
                uiTheme: theme.type === 'light' ? 'vs' : 'vs-dark',
                json: buildThemeJson(theme),
            });
        }
        this.removeBuiltinThemes();
        this.registered = true;
    }

    /**
     * Drops the four built-in Theia themes from the theme registry, so the theme picker and the
     * `workbench.colorTheme` enum only offer the five palettes and the custom palettes. A selection that
     * names a removed theme moves to the default theme of the operating system appearance.
     */
    protected removeBuiltinThemes(): void {
        // The registry is a public field of ThemeService without a removal method; register() has no
        // counterpart for one theme, so the entries are deleted and the registration is refreshed.
        const registry = this.themeService as unknown as { themes: Record<string, unknown> };
        for (const id of THEIA_BUILTIN_THEME_IDS) {
            delete registry.themes[id];
        }
        const current = this.themeService.getCurrentTheme();
        if (current && THEIA_BUILTIN_THEME_IDS.includes(current.id)) {
            this.themeService.setCurrentTheme(this.themeService.defaultTheme.id, true);
        }
        // A call without themes re-validates the active theme and refreshes the preference enum.
        this.themeService.register();
    }
}

/**
 * Declares `arkcode.theme.palettes` and `arkcode.theme.customPalettes`.
 *
 * The map description names every palette id and shows one entry, because a user or an AI assistant
 * edits this value in `settings.json` and the settings editor shows the description as help text.
 * The custom palettes belong to the Theme Designer: each entry stores its own id, display name,
 * base palette id and one hex color for every UI element role, and registers one workbench theme.
 */
export const palettePreferenceSchema: PreferenceSchema = {
    properties: {
        [PALETTE_PREFERENCE]: {
            type: 'object',
            default: {},
            description:
                'Maps a color theme id or label to a palette id, which sets the colors of the Agents app and of the app rail. '
                + 'The palette ids are ark-dark, graphite, midnight, paper and snow. '
                + 'Example: { "Dark Modern": "midnight" }.',
        },
        [CUSTOM_PALETTES_PREFERENCE]: {
            type: 'array',
            default: [],
            description:
                'Custom palettes created by Ark > Theme Designer. Each entry stores an id, a display name, the base palette id '
                + 'under "base" and one hex color under "colors" for every UI element role. Each palette registers its own color '
                + 'theme and applies live.',
        },
    },
};

/**
 * Writes the palette of the current workbench theme to `data-arkcode-palette` on the document
 * element, where `packages/agents/src/ui/style/palette.generated.css` reads it for the Agents app
 * and `agents-shell.css` reads it for the app rail.
 *
 * The attribute is written on start, on every theme change and on every change of the palette
 * preference, so editing `settings.json` repaints without a reload. While a custom palette theme is
 * active, its colors are also written as inline `--arkcode-agents-*` variables, because the
 * generated stylesheet only carries the five built-in palettes.
 */
@injectable()
export class PaletteAttributeContribution implements FrontendApplicationContribution {

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(CustomPaletteService)
    protected readonly customPaletteService: CustomPaletteService;

    onStart(): void {
        this.apply();
        this.themeService.onDidColorThemeChange(() => this.apply());
        this.preferenceService.onPreferenceChanged((event: PreferenceChange) => {
            if (event.preferenceName === PALETTE_PREFERENCE) {
                this.apply();
            }
        });
        this.customPaletteService.onDidChange(() => this.apply());
    }

    /** Resolves the palette of the current theme and writes the attribute and custom overrides. */
    protected apply(): void {
        const theme = this.themeService.getCurrentTheme();
        const custom = theme ? this.customPaletteService.paletteForTheme(theme.id) : undefined;
        if (custom) {
            document.documentElement.dataset.arkcodePalette = custom.base;
            this.applyCustomPalette(custom);
            return;
        }
        this.clearCustomPalette();
        const map = this.preferenceService.get<Record<string, unknown>>(PALETTE_PREFERENCE, {});
        const paletteId = resolvePaletteId(
            theme ? { id: theme.id, label: theme.label, type: theme.type } : { id: '', type: 'dark' },
            map
        );
        document.documentElement.dataset.arkcodePalette = paletteId;
    }

    /** Overrides every Agents palette role with the custom palette colors. */
    protected applyCustomPalette(palette: CustomPalette): void {
        const style = document.documentElement.style;
        for (const role of PALETTE_ROLES) {
            style.setProperty(`--arkcode-agents-${kebabRole(role)}`, palette.colors[role]);
        }
    }

    /** Removes the inline custom overrides, so the generated palette rules apply again. */
    protected clearCustomPalette(): void {
        const style = document.documentElement.style;
        for (const role of PALETTE_ROLES) {
            style.removeProperty(`--arkcode-agents-${kebabRole(role)}`);
        }
    }
}

export default new ContainerModule(bind => {
    bind(SelectionColorContribution).toSelf().inSingletonScope();
    bind(ColorContribution).toService(SelectionColorContribution);

    bind(IdeThemesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(IdeThemesContribution);

    bind(PreferenceContribution).toConstantValue({ schema: palettePreferenceSchema });

    bind(CustomPaletteService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(CustomPaletteService);

    bind(ThemeDesignerContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(ThemeDesignerContribution);
    bind(TitleBarMenuContribution).toService(ThemeDesignerContribution);

    bind(PaletteAttributeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PaletteAttributeContribution);
});
