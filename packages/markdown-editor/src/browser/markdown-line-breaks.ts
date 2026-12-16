import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';

export const MARKDOWN_LINE_BREAKS_PREFERENCE = 'arkcode.markdown.lineBreaks';

export const DEFAULT_MARKDOWN_LINE_BREAKS = true;

export function resolveMarkdownLineBreaks(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    return DEFAULT_MARKDOWN_LINE_BREAKS;
}

export const markdownLineBreaksPreferenceSchema: PreferenceSchema = {
    properties: {
        [MARKDOWN_LINE_BREAKS_PREFERENCE]: {
            type: 'boolean',
            default: DEFAULT_MARKDOWN_LINE_BREAKS,
            scope: PreferenceScope.User,
            description: 'Show each newline in Markdown source as a line break when rendered.'
        }
    }
};
