import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';

export const MARKDOWN_WIDTH_PREFERENCE = 'arkcode.markdown.editorWidth';

export type MarkdownWidthMode = 'compact' | 'wide' | 'full';

export const MARKDOWN_WIDTH_MODES: readonly MarkdownWidthMode[] = ['compact', 'wide', 'full'];

export const DEFAULT_MARKDOWN_WIDTH_MODE: MarkdownWidthMode = 'wide';

export const MARKDOWN_WIDTH_LABELS: Record<MarkdownWidthMode, string> = {
    compact: 'Compact',
    wide: 'Wide',
    full: 'Full'
};

export function resolveMarkdownWidthMode(value: unknown): MarkdownWidthMode {
    if (typeof value === 'string' && MARKDOWN_WIDTH_MODES.includes(value as MarkdownWidthMode)) {
        return value as MarkdownWidthMode;
    }
    return DEFAULT_MARKDOWN_WIDTH_MODE;
}

export const markdownWidthPreferenceSchema: PreferenceSchema = {
    properties: {
        [MARKDOWN_WIDTH_PREFERENCE]: {
            type: 'string',
            enum: [...MARKDOWN_WIDTH_MODES],
            default: DEFAULT_MARKDOWN_WIDTH_MODE,
            scope: PreferenceScope.User,
            description: 'Content width of the rendered Markdown view: compact uses a narrow reading column, wide uses a wider column, and full uses the whole editor pane.'
        }
    }
};
