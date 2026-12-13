import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceChange, PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import { PALETTE_PREFERENCE, resolvePaletteId } from './palette-resolution';
import { IDE_THEMES, buildThemeJson } from './themes';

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
        this.registered = true;
    }
}

/**
 * Declares `arkcode.theme.palettes`, the preference that maps a color theme to a palette.
 *
 * The description names every palette id and shows one entry, because a user or an AI assistant
 * edits this value in `settings.json` and the settings editor shows the description as help text.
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
    },
};

/**
 * Writes the palette of the current workbench theme to `data-arkcode-palette` on the document
 * element, where `packages/agents/src/ui/style/palette.generated.css` reads it for the Agents app
 * and `agents-shell.css` reads it for the app rail.
 *
 * The attribute is written on start, on every theme change and on every change of the palette
 * preference, so editing `settings.json` repaints without a reload.
 */
@injectable()
export class PaletteAttributeContribution implements FrontendApplicationContribution {

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    onStart(): void {
        this.apply();
        this.themeService.onDidColorThemeChange(() => this.apply());
        this.preferenceService.onPreferenceChanged((event: PreferenceChange) => {
            if (event.preferenceName === PALETTE_PREFERENCE) {
                this.apply();
            }
        });
    }

    /** Resolves the palette of the current theme and writes the attribute. */
    protected apply(): void {
        const theme = this.themeService.getCurrentTheme();
        const map = this.preferenceService.get<Record<string, unknown>>(PALETTE_PREFERENCE, {});
        const paletteId = resolvePaletteId(
            theme ? { id: theme.id, label: theme.label, type: theme.type } : { id: '', type: 'dark' },
            map
        );
        document.documentElement.dataset.arkcodePalette = paletteId;
    }
}

export default new ContainerModule(bind => {
    bind(IdeThemesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(IdeThemesContribution);

    bind(PreferenceContribution).toConstantValue({ schema: palettePreferenceSchema });

    bind(PaletteAttributeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PaletteAttributeContribution);
});
