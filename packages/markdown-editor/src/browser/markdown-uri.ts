import { URI } from '@theia/core/lib/common';

export const MARKDOWN_EDITOR_WIDGET_ID = 'arkcode-markdown-editor';

export function isMarkdownUri(uri: URI | undefined): boolean {
    if (!uri) {
        return false;
    }
    const fileName = uri.path.base.toLowerCase();
    return fileName.endsWith('.md') || fileName.endsWith('.markdown');
}
