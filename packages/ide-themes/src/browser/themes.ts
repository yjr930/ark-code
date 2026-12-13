/**
 * Color themes for the Ark Code IDE workbench.
 *
 * The five palettes are the shared palettes of `@arkcode/palette`, which the Web UI and the desktop
 * Agents shell render as well, so the IDE, the Web UI and the Agents app show the same colors. The
 * palette identifiers, labels and descriptions come from that package.
 *
 * The workbench colors use VS Code color keys, and Theia maps every key `x.y` to the CSS variable
 * `--theia-x-y`. Syntax colors are derived from the same palette and raised to a WCAG contrast of
 * 4.5:1 against `editor.background` when the palette value is lower.
 */

import { PALETTE_IDS, Palette, PaletteId, palettes } from '@arkcode/palette';

export type IdeThemeType = 'dark' | 'light';

/** The palette roles of `@arkcode/palette`, keyed by role name. */
export type IdeThemePalette = Palette['colors'];

export interface IdeTheme {
    id: string;
    label: string;
    type: IdeThemeType;
    description: string;
    palette: IdeThemePalette;
}

export interface IdeThemeTokenColor {
    name?: string;
    scope?: string | string[];
    settings: Record<string, string>;
}

export interface IdeThemeJson {
    name: string;
    type: IdeThemeType;
    colors: Record<string, string>;
    tokenColors: IdeThemeTokenColor[];
}

/**
 * Builds the workbench theme of a palette. The label, the type and the description come from the
 * shared palette, so the theme picker shows the same words as the Web UI and the Agents app.
 */
function ideTheme(id: PaletteId): IdeTheme {
    const palette: Palette = palettes[id];
    return {
        id: palette.id,
        label: palette.label,
        type: palette.group,
        description: palette.description,
        palette: palette.colors,
    };
}

export const IDE_THEMES: IdeTheme[] = PALETTE_IDS.map(ideTheme);

/** Contrast that body text and syntax colors have to reach against their background. */
const MINIMUM_CONTRAST = 4.5;

type Channels = [number, number, number];

function parseHex(hex: string): Channels {
    const value = hex.replace('#', '');
    return [
        parseInt(value.slice(0, 2), 16),
        parseInt(value.slice(2, 4), 16),
        parseInt(value.slice(4, 6), 16),
    ];
}

function toHex(channels: Channels): string {
    return '#' + channels.map(channel => {
        const bounded = Math.max(0, Math.min(255, Math.round(channel)));
        return bounded.toString(16).padStart(2, '0');
    }).join('');
}

/** Mixes `weight` of `to` into `from`, where a weight of 0 returns `from` and a weight of 1 returns `to`. */
export function mix(from: string, to: string, weight: number): string {
    const a = parseHex(from);
    const b = parseHex(to);
    return toHex([
        a[0] + (b[0] - a[0]) * weight,
        a[1] + (b[1] - a[1]) * weight,
        a[2] + (b[2] - a[2]) * weight,
    ]);
}

function channelLuminance(channel: number): number {
    const scaled = channel / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
}

export function luminance(hex: string): number {
    const [r, g, b] = parseHex(hex);
    return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

export function contrastRatio(foreground: string, background: string): number {
    const a = luminance(foreground);
    const b = luminance(background);
    const lighter = Math.max(a, b);
    const darker = Math.min(a, b);
    return (lighter + 0.05) / (darker + 0.05);
}

/** Raises `color` until it reaches `minimum` contrast on `background`, and keeps the hue. */
export function ensureContrast(color: string, background: string, minimum = MINIMUM_CONTRAST): string {
    if (contrastRatio(color, background) >= minimum) {
        return color;
    }
    const toward = luminance(background) < 0.2 ? '#ffffff' : '#000000';
    for (let step = 1; step <= 100; step++) {
        const candidate = mix(color, toward, step / 100);
        if (contrastRatio(candidate, background) >= minimum) {
            return candidate;
        }
    }
    return toward;
}

/** Picks the palette background or white as the foreground on a filled surface of `color`. */
function inkOn(color: string, palette: IdeThemePalette): string {
    return contrastRatio(palette.bg, color) >= contrastRatio('#ffffff', color) ? palette.bg : '#ffffff';
}

export interface HslColor {
    hue: number;
    saturation: number;
    lightness: number;
}

export function toHsl(hex: string): HslColor {
    const channels = parseHex(hex).map(channel => channel / 255);
    const [r, g, b] = channels;
    const maximum = Math.max(r, g, b);
    const minimum = Math.min(r, g, b);
    const lightness = (maximum + minimum) / 2;
    const delta = maximum - minimum;
    if (delta === 0) {
        return { hue: 0, saturation: 0, lightness };
    }
    const saturation = delta / (1 - Math.abs(2 * lightness - 1));
    let hue: number;
    if (maximum === r) {
        hue = 60 * (((g - b) / delta) % 6);
    } else if (maximum === g) {
        hue = 60 * ((b - r) / delta + 2);
    } else {
        hue = 60 * ((r - g) / delta + 4);
    }
    return { hue: (hue + 360) % 360, saturation, lightness };
}

export function fromHsl(hue: number, saturation: number, lightness: number): string {
    const h = ((hue % 360) + 360) % 360;
    const s = Math.min(1, Math.max(0, saturation));
    const l = Math.min(1, Math.max(0, lightness));
    const chroma = (1 - Math.abs(2 * l - 1)) * s;
    const secondary = chroma * (1 - Math.abs(((h / 60) % 2) - 1));
    const offset = l - chroma / 2;
    const [r, g, b] = h < 60 ? [chroma, secondary, 0]
        : h < 120 ? [secondary, chroma, 0]
            : h < 180 ? [0, chroma, secondary]
                : h < 240 ? [0, secondary, chroma]
                    : h < 300 ? [secondary, 0, chroma]
                        : [chroma, 0, secondary];
    return toHex([(r + offset) * 255, (g + offset) * 255, (b + offset) * 255]);
}

/** Turns the hue of `color` by `degrees`, and moves lightness toward the target. */
export function rotateHue(color: string, degrees: number, lightness?: number, saturation?: number): string {
    const hsl = toHsl(color);
    return fromHsl(
        hsl.hue + degrees,
        saturation ?? hsl.saturation,
        lightness ?? hsl.lightness,
    );
}

/** Circular distance of two hues in degrees. */
export function hueDistance(first: number, second: number): number {
    const difference = Math.abs(first - second) % 360;
    return difference > 180 ? 360 - difference : difference;
}

/**
 * Derives the keyword color from the palette accent.
 *
 * A palette accent is a fill color with an ink pair, and its hue often repeats the hue of another syntax role,
 * so the accent is rotated to the hue slot that is farthest from the other roles. The rotation keeps the accent
 * saturation, moves the lightness into a readable band, and the result is raised to the contrast rules.
 */
function deriveKeyword(palette: IdeThemePalette, occupied: string[]): string {
    const accent = toHsl(palette.accent);
    const saturation = Math.min(0.85, Math.max(0.48, accent.saturation));
    const lightness = luminance(palette.bg) < 0.2 ? 0.7 : 0.4;
    const occupiedHues = occupied
        .map(color => toHsl(color))
        .filter(color => color.saturation >= 0.15)
        .map(color => color.hue);
    let best = { hue: accent.hue, score: -1 };
    for (let rotation = 0; rotation < 360; rotation += 5) {
        const hue = (accent.hue + rotation) % 360;
        const candidate = fromHsl(hue, saturation, lightness);
        if (contrastRatio(candidate, palette.bg) < MINIMUM_CONTRAST) {
            continue;
        }
        if (contrastRatio(candidate, palette.text) < 1.8) {
            continue;
        }
        const score = Math.min(...occupiedHues.map(other => hueDistance(hue, other)));
        if (score > best.score + 0.001) {
            best = { hue, score };
        }
    }
    return ensureContrast(fromHsl(best.hue, saturation, lightness), palette.bg);
}

interface SyntaxColors {
    comment: string;
    string: string;
    number: string;
    keyword: string;
    operator: string;
    func: string;
    type: string;
    variable: string;
    parameter: string;
    attributeValue: string;
    invalid: string;
}

/** Returns the syntax colors of a palette, each raised to 4.5:1 on the editor background. */
export function syntaxColors(palette: IdeThemePalette): SyntaxColors {
    const on = (color: string): string => ensureContrast(color, palette.bg);
    const string = on(palette.sessionReady);
    const number = on(palette.warning);
    const func = on(palette.info);
    const type = on(palette.saved);
    return {
        comment: on(palette.muted2),
        string,
        number,
        keyword: deriveKeyword(palette, [string, number, func, type]),
        operator: palette.textSoft,
        func,
        type,
        variable: palette.text,
        parameter: palette.textSoft,
        attributeValue: string,
        invalid: on(palette.danger),
    };
}

export function buildTokenColors(palette: IdeThemePalette): IdeThemeTokenColor[] {
    const syntax = syntaxColors(palette);
    return [
        {
            name: 'Comment',
            scope: ['comment', 'punctuation.definition.comment'],
            settings: { foreground: syntax.comment, fontStyle: 'italic' },
        },
        {
            name: 'String',
            scope: ['string', 'punctuation.definition.string'],
            settings: { foreground: syntax.string },
        },
        {
            name: 'Number and constant',
            scope: [
                'number',
                'constant.numeric',
                'constant.language',
                'constant.character.escape',
                'support.constant',
            ],
            settings: { foreground: syntax.number },
        },
        {
            name: 'Keyword and storage',
            scope: ['keyword', 'storage', 'storage.type', 'keyword.control'],
            settings: { foreground: syntax.keyword },
        },
        {
            name: 'Operator and punctuation',
            scope: ['operator', 'punctuation.separator', 'punctuation.terminator'],
            settings: { foreground: syntax.operator },
        },
        {
            name: 'Function',
            scope: ['function', 'entity.name.function', 'support.function', 'meta.function-call'],
            settings: { foreground: syntax.func },
        },
        {
            name: 'Class and type',
            scope: [
                'class',
                'entity.name.class',
                'entity.name.type',
                'support.class',
                'support.type',
                'entity.other.inherited-class',
            ],
            settings: { foreground: syntax.type },
        },
        {
            name: 'Variable',
            scope: ['variable', 'variable.other', 'meta.object-literal.key', 'variable.object.property'],
            settings: { foreground: syntax.variable },
        },
        {
            name: 'Parameter',
            scope: ['parameter'],
            settings: { foreground: syntax.parameter },
        },
        {
            name: 'Tag',
            scope: ['entity.name.tag', 'punctuation.definition.tag'],
            settings: { foreground: syntax.keyword },
        },
        {
            name: 'Attribute name',
            scope: ['entity.other.attribute-name'],
            settings: { foreground: syntax.type },
        },
        {
            name: 'Attribute value',
            scope: ['entity.other.attribute-value'],
            settings: { foreground: syntax.attributeValue },
        },
        {
            name: 'Invalid',
            scope: ['invalid', 'invalid.illegal'],
            settings: { foreground: syntax.invalid, fontStyle: 'underline' },
        },
        {
            name: 'Markup heading',
            scope: ['markup.heading'],
            settings: { foreground: palette.text, fontStyle: 'bold' },
        },
        {
            name: 'Markup bold',
            scope: ['markup.bold'],
            settings: { foreground: palette.text, fontStyle: 'bold' },
        },
        {
            name: 'Markup italic',
            scope: ['markup.italic'],
            settings: { foreground: palette.text, fontStyle: 'italic' },
        },
        {
            name: 'Markup link and raw text',
            scope: ['markup.underline.link', 'markup.inline.raw'],
            settings: { foreground: syntax.keyword },
        },
        {
            name: 'Diff header',
            scope: ['diff.header'],
            settings: { foreground: palette.muted },
        },
    ];
}

export function buildColors(palette: IdeThemePalette): Record<string, string> {
    const p = palette;
    const syntax = syntaxColors(p);
    const bright = (color: string): string => mix(color, p.text, 0.18);
    // The side bar foreground comes from `muted`, which is raised to body text contrast.
    const sideBarForeground = ensureContrast(p.muted, p.sidebar);
    const debuggingForeground = inkOn(p.warning, p);
    return {
        'foreground': p.text,
        'descriptionForeground': p.muted,
        'errorForeground': p.danger,
        'focusBorder': p.accent,
        'contrastBorder': p.line,
        'selection.background': p.accentSoft,
        'icon.foreground': p.muted,
        'widget.shadow': '#00000000',
        'scrollbar.shadow': '#00000000',
        'scrollbarSlider.background': p.line,
        'scrollbarSlider.hoverBackground': p.muted2,
        'scrollbarSlider.activeBackground': p.muted,

        'editor.background': p.bg,
        'editor.foreground': p.text,
        'editor.lineHighlightBackground': mix(p.bg, p.text, 0.04),
        'editor.lineHighlightBorder': '#00000000',
        'editor.rangeHighlightBackground': mix(p.bg, p.info, 0.12),
        'editor.findRangeHighlightBackground': mix(p.bg, p.info, 0.1),
        'editorLineNumber.foreground': p.muted2,
        'editorLineNumber.activeForeground': p.muted,
        'editorCursor.foreground': p.accent,
        'editor.selectionBackground': p.accentSoft,
        'editor.inactiveSelectionBackground': p.surface2,
        'editor.selectionHighlightBackground': mix(p.bg, p.accent, 0.18),
        'editor.wordHighlightBackground': mix(p.bg, p.info, 0.18),
        'editor.wordHighlightStrongBackground': mix(p.bg, p.info, 0.3),
        'editor.findMatchBackground': mix(p.bg, p.warning, 0.35),
        'editor.findMatchHighlightBackground': mix(p.bg, p.warning, 0.18),
        'editorIndentGuide.background1': p.lineSoft,
        'editorIndentGuide.activeBackground1': p.line,
        'editorWhitespace.foreground': p.lineSoft,
        'editorRuler.foreground': p.lineSoft,
        'editorBracketMatch.background': p.accentSoft,
        'editorBracketMatch.border': p.accent,
        'editorBracketHighlight.foreground1': syntax.keyword,
        'editorBracketHighlight.foreground2': syntax.func,
        'editorBracketHighlight.foreground3': syntax.type,
        'editorBracketHighlight.foreground4': syntax.string,
        'editorBracketHighlight.foreground5': syntax.number,
        'editorBracketHighlight.foreground6': syntax.invalid,
        'editorBracketHighlight.unexpectedBracket.foreground': syntax.invalid,
        'editorBracketPairGuide.background1': mix(p.bg, syntax.keyword, 0.45),
        'editorBracketPairGuide.background2': mix(p.bg, syntax.func, 0.45),
        'editorBracketPairGuide.background3': mix(p.bg, syntax.type, 0.45),
        'editorBracketPairGuide.background4': mix(p.bg, syntax.string, 0.45),
        'editorBracketPairGuide.background5': mix(p.bg, syntax.number, 0.45),
        'editorBracketPairGuide.background6': mix(p.bg, syntax.invalid, 0.45),
        'editorBracketPairGuide.activeBackground1': mix(p.bg, syntax.keyword, 0.75),
        'editorBracketPairGuide.activeBackground2': mix(p.bg, syntax.func, 0.75),
        'editorBracketPairGuide.activeBackground3': mix(p.bg, syntax.type, 0.75),
        'editorBracketPairGuide.activeBackground4': mix(p.bg, syntax.string, 0.75),
        'editorBracketPairGuide.activeBackground5': mix(p.bg, syntax.number, 0.75),
        'editorBracketPairGuide.activeBackground6': mix(p.bg, syntax.invalid, 0.75),
        'editorError.foreground': p.danger,
        'editorWarning.foreground': p.warning,
        'editorInfo.foreground': p.info,
        'editorHint.foreground': p.muted,
        'editorGutter.background': p.bg,
        'editorGutter.addedBackground': p.sessionReady,
        'editorGutter.modifiedBackground': p.info,
        'editorGutter.deletedBackground': p.danger,
        'editorWidget.background': p.surface,
        'editorWidget.foreground': p.text,
        'editorWidget.border': p.line,
        'editorHoverWidget.background': p.surface2,
        'editorHoverWidget.foreground': p.text,
        'editorHoverWidget.border': p.line,
        'editorHoverWidget.statusBarBackground': p.surface3,
        'editorSuggestWidget.background': p.surface3,
        'editorSuggestWidget.foreground': p.text,
        'editorSuggestWidget.border': p.line,
        'editorSuggestWidget.selectedBackground': p.accentSoft,
        'editorSuggestWidget.highlightForeground': p.accent,
        'editorSuggestWidget.focusHighlightForeground': p.accent,
        'minimap.background': p.bg,
        'minimap.selectionHighlight': p.accentSoft,
        'minimapSlider.background': p.line,
        'minimapSlider.hoverBackground': p.muted2,
        'minimapSlider.activeBackground': p.muted,
        'editorOverviewRuler.border': p.line,
        'editorOverviewRuler.bracketMatchForeground': p.accent,
        'editorOverviewRuler.findMatchForeground': mix(p.warning, p.bg, 0.2),
        'diffEditor.insertedTextBackground': `${p.sessionReady}22`,
        'diffEditor.removedTextBackground': `${p.danger}22`,
        'diffEditor.insertedLineBackground': `${p.sessionReady}14`,
        'diffEditor.removedLineBackground': `${p.danger}14`,
        'diffEditor.unchangedRegionBackground': p.surface2,
        'diffEditor.border': p.line,

        'actionBar.toggledBackground': p.surface2,

        'sideBar.background': p.sidebar,
        'sideBar.foreground': sideBarForeground,
        'sideBar.border': p.line,
        'sideBarSectionHeader.background': p.sidebar,
        'sideBarSectionHeader.foreground': p.textSoft,
        'sideBarSectionHeader.border': p.line,
        'sideBarTitle.foreground': p.muted,
        'activityBar.background': p.sidebar,
        'activityBar.foreground': p.textSoft,
        'activityBar.inactiveForeground': p.muted,
        'activityBar.activeBorder': p.accent,
        'activityBar.dropBorder': p.accent,
        'activityBar.border': p.line,
        'activityBarBadge.background': p.accent,
        'activityBarBadge.foreground': p.accentInk,
        'titleBar.activeBackground': p.sidebar,
        'titleBar.activeForeground': p.text,
        'titleBar.inactiveBackground': p.sidebar,
        'titleBar.inactiveForeground': p.muted,
        'titleBar.border': p.line,
        'statusBar.background': p.sidebar,
        'statusBar.foreground': p.textSoft,
        'statusBar.border': p.line,
        'statusBar.noFolderBackground': p.sidebar,
        'statusBar.debuggingBackground': p.warning,
        'statusBar.debuggingForeground': debuggingForeground,
        'statusBarItem.hoverBackground': p.hover,
        'statusBarItem.activeBackground': p.surface3,
        'statusBarItem.remoteBackground': p.accent,
        'statusBarItem.remoteForeground': p.accentInk,
        'statusBarItem.errorBackground': p.danger,
        'statusBarItem.errorForeground': inkOn(p.danger, p),
        'statusBarItem.warningBackground': p.warning,
        'statusBarItem.warningForeground': debuggingForeground,
        'panel.background': p.sidebar,
        'panel.border': p.line,
        'panelTitle.activeForeground': p.text,
        'panelTitle.activeBorder': p.accent,
        'panelTitle.inactiveForeground': p.muted,
        'panelSectionHeader.background': p.sidebar,

        'editorGroup.border': p.line,
        'editorGroupHeader.tabsBackground': p.sidebar,
        'editorGroupHeader.tabsBorder': p.line,
        'editorGroupHeader.border': p.line,
        'editorGroupHeader.noTabsBackground': p.sidebar,
        'tab.activeBackground': p.bg,
        'tab.activeForeground': p.text,
        'tab.activeBorderTop': p.accent,
        'tab.activeBorder': p.bg,
        'tab.inactiveBackground': p.sidebar,
        'tab.inactiveForeground': p.muted,
        'tab.border': p.line,
        'tab.hoverBackground': p.hover,
        'tab.hoverForeground': p.text,
        'tab.unfocusedActiveBackground': p.bg,
        'tab.unfocusedActiveForeground': p.textSoft,
        'tab.unfocusedInactiveBackground': p.sidebar,
        'tab.activeModifiedBorder': p.warning,
        'tab.inactiveModifiedBorder': p.muted2,
        'tab.selectedBackground': p.surface2,
        'tab.selectedForeground': p.text,
        'tab.lastPinnedBorder': p.line,

        'breadcrumb.background': p.bg,
        'breadcrumb.foreground': p.muted,
        'breadcrumb.focusForeground': p.text,
        'breadcrumb.activeSelectionForeground': p.text,

        'list.activeSelectionBackground': p.accentSoft,
        'list.activeSelectionForeground': p.text,
        'list.activeSelectionIconForeground': p.accent,
        // The Explorer draws the selected row with the inactive key while the editor holds the focus.
        'list.inactiveSelectionBackground': p.hover,
        'list.inactiveSelectionForeground': p.text,
        'list.hoverBackground': p.hover,
        'list.hoverForeground': p.text,
        'list.focusBackground': p.accentSoft,
        'list.focusForeground': p.text,
        'list.focusOutline': p.accent,
        'list.inactiveFocusOutline': p.lineSoft,
        'list.highlightForeground': p.accent,
        'list.dropBackground': p.accentSoft,
        'list.focusAndSelectionOutline': p.accent,
        'list.errorForeground': p.danger,
        'list.warningForeground': p.warning,
        'list.invalidItemForeground': p.danger,

        'tree.indentGuidesStroke': p.line,

        'input.background': p.input,
        'input.foreground': p.text,
        'input.border': p.line,
        'input.placeholderForeground': p.muted2,
        'inputOption.activeBackground': p.accentSoft,
        'inputOption.activeBorder': p.accent,
        'inputOption.activeForeground': p.text,
        'inputValidation.errorBackground': p.surface,
        'inputValidation.errorBorder': p.danger,
        'inputValidation.warningBorder': p.warning,
        'inputValidation.infoBorder': p.info,

        'dropdown.background': p.surface,
        'dropdown.foreground': p.text,
        'dropdown.border': p.line,
        'dropdown.listBackground': p.surface,

        'button.background': p.accent,
        'button.foreground': p.accentInk,
        'button.hoverBackground': mix(p.accent, p.text, 0.15),
        'button.secondaryBackground': p.surface2,
        'button.secondaryForeground': p.text,
        'button.secondaryHoverBackground': p.hover,
        'badge.background': p.accent,
        'badge.foreground': p.accentInk,

        'menu.background': p.surface,
        'menu.foreground': p.text,
        'menu.selectionBackground': p.accentSoft,
        'menu.selectionForeground': p.text,
        'menu.border': p.line,
        'menu.separatorBackground': p.line,
        'menubar.selectionBackground': p.hover,
        'menubar.selectionForeground': p.text,

        'quickInput.background': p.surface,
        'quickInput.foreground': p.text,
        'quickInputList.focusBackground': p.accentSoft,
        'quickInputList.focusForeground': p.text,
        'pickerGroup.border': p.line,
        'pickerGroup.foreground': p.muted,

        'searchEditor.textInputBorder': p.line,
        'settings.textInputBorder': p.line,
        'settings.numberInputBorder': p.line,

        'notifications.background': p.surface,
        'notifications.foreground': p.text,
        'notifications.border': p.line,
        'notificationCenterHeader.background': p.surface2,
        'notificationCenterHeader.foreground': p.text,
        'notificationsErrorIcon.foreground': p.danger,
        'notificationsWarningIcon.foreground': p.warning,
        'notificationsInfoIcon.foreground': p.info,

        'peekView.border': p.line,
        'peekViewEditor.background': p.surface,
        'peekViewEditor.matchHighlightBackground': p.accentSoft,
        'peekViewResult.background': p.surface,
        'peekViewResult.selectionBackground': p.accentSoft,
        'peekViewResult.selectionForeground': p.text,
        'peekViewTitle.background': p.surface,
        'peekViewTitleLabel.foreground': p.text,
        'peekViewTitleDescription.foreground': p.muted,

        'textBlockQuote.background': p.surface2,
        'textBlockQuote.border': p.line,
        'textCodeBlock.background': p.surface2,
        'textPreformat.foreground': p.textSoft,
        'textLink.foreground': p.accent,
        'textLink.activeForeground': p.accent,

        'checkbox.background': p.input,
        'checkbox.foreground': p.text,
        'checkbox.border': p.line,
        'checkbox.selectBackground': p.surface3,
        'checkbox.selectBorder': p.accent,
        'progressBar.background': p.accent,
        'widget.border': p.line,
        'ports.iconRunningProcessForeground': p.sessionReady,
        'notebook.cellBorderColor': p.line,
        'notebook.selectedCellBackground': p.surface3,
        'toolbar.hoverBackground': p.hover,
        'toolbar.activeBackground': p.surface3,

        'gitDecoration.addedResourceForeground': p.sessionReady,
        'gitDecoration.modifiedResourceForeground': p.info,
        'gitDecoration.deletedResourceForeground': p.danger,
        'gitDecoration.untrackedResourceForeground': p.sessionReady,
        'gitDecoration.ignoredResourceForeground': p.muted2,
        'gitDecoration.conflictingResourceForeground': p.warning,

        'terminal.background': p.bg,
        'terminal.foreground': p.text,
        'terminal.border': p.line,
        'terminal.selectionBackground': p.accentSoft,
        'terminal.inactiveSelectionBackground': p.surface2,
        'terminalCursor.foreground': p.accent,
        'terminal.ansiBlack': p.surface3,
        'terminal.ansiRed': p.danger,
        'terminal.ansiGreen': p.sessionReady,
        'terminal.ansiYellow': p.warning,
        'terminal.ansiBlue': p.info,
        'terminal.ansiMagenta': p.saved,
        'terminal.ansiCyan': p.userAccent,
        'terminal.ansiWhite': p.text,
        'terminal.ansiBrightBlack': mix(p.surface3, p.text, 0.35),
        'terminal.ansiBrightRed': bright(p.danger),
        'terminal.ansiBrightGreen': bright(p.sessionReady),
        'terminal.ansiBrightYellow': bright(p.warning),
        'terminal.ansiBrightBlue': bright(p.info),
        'terminal.ansiBrightMagenta': bright(p.saved),
        'terminal.ansiBrightCyan': bright(p.userAccent),
        'terminal.ansiBrightWhite': p.text,

        'debugIcon.breakpointForeground': p.danger,
        'debugIcon.startForeground': p.sessionReady,
        'editorLightBulb.foreground': p.warning,
        // Kept for readers of the token colors: both share the raised syntax values.
        'editorLink.activeForeground': syntax.keyword,
    };
}

export function buildThemeJson(theme: IdeTheme): IdeThemeJson {
    return {
        name: theme.id,
        type: theme.type,
        colors: buildColors(theme.palette),
        // The Monaco theme registry always prepends a default rule from `editor.foreground`,
        // so the global default foreground comes from that workbench color.
        tokenColors: buildTokenColors(theme.palette),
    };
}

export function findTheme(id: string): IdeTheme | undefined {
    return IDE_THEMES.find(theme => theme.id === id);
}
