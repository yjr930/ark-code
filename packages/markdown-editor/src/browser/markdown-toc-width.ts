import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';

export const MARKDOWN_TOC_WIDTH_PREFERENCE = 'arkcode.markdown.tocWidth';

export const DEFAULT_MARKDOWN_TOC_WIDTH = 240;

export const MARKDOWN_TOC_WIDTH_MIN = 160;

export const MARKDOWN_TOC_WIDTH_MAX = 480;

export function clampMarkdownTocWidth(value: number): number {
    if (!Number.isFinite(value)) {
        return DEFAULT_MARKDOWN_TOC_WIDTH;
    }
    const rounded = Math.round(value);
    return Math.min(MARKDOWN_TOC_WIDTH_MAX, Math.max(MARKDOWN_TOC_WIDTH_MIN, rounded));
}

export function resolveMarkdownTocWidth(value: unknown): number {
    if (typeof value === 'number') {
        return clampMarkdownTocWidth(value);
    }
    if (typeof value === 'string' && value.trim() !== '') {
        return clampMarkdownTocWidth(Number(value));
    }
    return DEFAULT_MARKDOWN_TOC_WIDTH;
}

export const markdownTocWidthPreferenceSchema: PreferenceSchema = {
    properties: {
        [MARKDOWN_TOC_WIDTH_PREFERENCE]: {
            type: 'number',
            minimum: MARKDOWN_TOC_WIDTH_MIN,
            maximum: MARKDOWN_TOC_WIDTH_MAX,
            default: DEFAULT_MARKDOWN_TOC_WIDTH,
            scope: PreferenceScope.User,
            description: 'Width in pixels of the table of contents sidebar in the rendered Markdown view.'
        }
    }
};
