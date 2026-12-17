import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';

export const MARKDOWN_TOC_SIDE_PREFERENCE = 'arkcode.markdown.tocSide';

export type MarkdownTocSide = 'left' | 'right';

export const MARKDOWN_TOC_SIDES: readonly MarkdownTocSide[] = ['left', 'right'];

export const DEFAULT_MARKDOWN_TOC_SIDE: MarkdownTocSide = 'left';

export function resolveMarkdownTocSide(value: unknown): MarkdownTocSide {
    if (typeof value === 'string' && MARKDOWN_TOC_SIDES.includes(value as MarkdownTocSide)) {
        return value as MarkdownTocSide;
    }
    return DEFAULT_MARKDOWN_TOC_SIDE;
}

export const markdownTocSidePreferenceSchema: PreferenceSchema = {
    properties: {
        [MARKDOWN_TOC_SIDE_PREFERENCE]: {
            type: 'string',
            enum: [...MARKDOWN_TOC_SIDES],
            default: DEFAULT_MARKDOWN_TOC_SIDE,
            scope: PreferenceScope.User,
            description: 'Side of the rendered Markdown view on which the table of contents is displayed: left or right.'
        }
    }
};
