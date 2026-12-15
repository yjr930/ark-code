import type { Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

export interface MarkdownBlock {
    id: string;
    type: string;
    from: number;
    to: number;
    source: string;
}

export interface ActiveMarkdownEdit {
    id: string;
    from: number;
    to: number;
    source: string;
}

const markdownParser = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkFrontmatter, ['yaml']);

export function parseMarkdownBlocks(source: string, activeEdit?: ActiveMarkdownEdit): MarkdownBlock[] {
    const tree = markdownParser.parse(source) as Root;
    const blocks = tree.children.flatMap((node): MarkdownBlock[] => {
        const from = node.position?.start.offset;
        const to = node.position?.end.offset;
        if (from === undefined || to === undefined) {
            return [];
        }
        return [{
            id: `markdown-block:${node.type}:${from}:${to}`,
            type: node.type,
            from,
            to,
            source: source.slice(from, to)
        }];
    });

    if (activeEdit) {
        const containingIndex = blocks.findIndex(block => block.from <= activeEdit.from && block.to >= activeEdit.from);
        const followingIndex = blocks.findIndex(block => block.from >= activeEdit.from && block.from <= activeEdit.to);
        const activeIndex = containingIndex >= 0 ? containingIndex : followingIndex;
        if (activeIndex >= 0 && activeEdit.id !== 'markdown-block:empty') {
            blocks[activeIndex] = { ...blocks[activeIndex], id: activeEdit.id };
        }
    }

    return blocks;
}
