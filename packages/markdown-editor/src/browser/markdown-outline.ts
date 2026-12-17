import type { Nodes, Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

export interface MarkdownOutlineEntry {
    level: number;
    offset: number;
    text: string;
}

const markdownOutlineParser = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkFrontmatter, ['yaml']);

export function parseMarkdownOutline(source: string): MarkdownOutlineEntry[] {
    const tree = markdownOutlineParser.parse(source) as Root;
    const entries: MarkdownOutlineEntry[] = [];
    collectHeadingEntries(tree, entries);
    return entries;
}

function collectHeadingEntries(node: Nodes, entries: MarkdownOutlineEntry[]): void {
    if (node.type === 'heading') {
        const offset = node.position?.start.offset;
        if (offset !== undefined) {
            entries.push({
                level: node.depth,
                offset,
                text: normalizeHeadingText(extractNodeText(node))
            });
        }
        return;
    }
    const children = (node as { children?: Nodes[] }).children;
    if (!children) {
        return;
    }
    for (const child of children) {
        collectHeadingEntries(child, entries);
    }
}

function extractNodeText(node: Nodes): string {
    switch (node.type) {
        case 'text':
        case 'inlineCode':
        case 'code':
            return node.value;
        case 'image':
            return node.alt ?? '';
        default:
            break;
    }
    const children = (node as { children?: Nodes[] }).children;
    if (!children) {
        return '';
    }
    return children.map(child => extractNodeText(child)).join('');
}

function normalizeHeadingText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}
