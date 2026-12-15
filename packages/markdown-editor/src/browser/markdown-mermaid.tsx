import * as React from '@theia/core/shared/react';
import mermaid from 'mermaid';

type MermaidTheme = 'default' | 'dark';

interface HastNode {
    type?: string;
    tagName?: string;
    value?: string;
    className?: string | string[];
    properties?: Record<string, unknown>;
    children?: HastNode[];
}

interface MermaidDiagramState {
    svg?: string;
    error?: string;
}

const MAX_CACHE_ENTRIES = 64;
const mermaidCache = new Map<string, string>();
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
let mermaidIdCounter = 0;

function isElementNode(node: HastNode | undefined): node is HastNode {
    return Boolean(node && node.type === 'element');
}

function hasMermaidClassName(node: HastNode): boolean {
    const classValues: unknown[] = [];
    if (Array.isArray(node.className)) {
        classValues.push(...node.className);
    } else if (typeof node.className === 'string') {
        classValues.push(...node.className.split(/\s+/));
    }
    const properties = node.properties;
    if (properties) {
        const propertyClass = properties.className;
        if (Array.isArray(propertyClass)) {
            classValues.push(...propertyClass);
        } else if (typeof propertyClass === 'string') {
            classValues.push(...propertyClass.split(/\s+/));
        }
        const propertyClassList = properties.class;
        if (Array.isArray(propertyClassList)) {
            classValues.push(...propertyClassList);
        } else if (typeof propertyClassList === 'string') {
            classValues.push(...propertyClassList.split(/\s+/));
        }
    }
    return classValues.some(value => typeof value === 'string' && value.toLowerCase() === 'language-mermaid');
}

function collectText(node: HastNode): string {
    if (node.type === 'text' && typeof node.value === 'string') {
        return node.value;
    }
    if (!Array.isArray(node.children)) {
        return '';
    }
    let text = '';
    for (const child of node.children) {
        text += collectText(child);
    }
    return text;
}

export function mermaidCodeFromNode(node: unknown): string | undefined {
    if (!node || typeof node !== 'object') {
        return undefined;
    }
    const root = node as HastNode;
    if (!Array.isArray(root.children)) {
        return undefined;
    }
    for (const child of root.children) {
        if (isElementNode(child) && child.tagName === 'code' && hasMermaidClassName(child)) {
            return collectText(child);
        }
    }
    return undefined;
}

interface ParsedColor {
    r: number;
    g: number;
    b: number;
    a: number;
}

function parseRgbColor(color: string | null | undefined): ParsedColor | undefined {
    if (!color) {
        return undefined;
    }
    const match = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(color.trim());
    if (!match) {
        return undefined;
    }
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    const a = match[4] === undefined ? 1 : Number(match[4]);
    if (![r, g, b, a].every(value => Number.isFinite(value))) {
        return undefined;
    }
    return { r, g, b, a };
}

function themeFromElement(element: Element | null): MermaidTheme | undefined {
    if (!element) {
        return undefined;
    }
    const backgroundColor = getComputedStyle(element).backgroundColor;
    const parsed = parseRgbColor(backgroundColor);
    if (!parsed || parsed.a === 0) {
        return undefined;
    }
    const luminance = 0.299 * parsed.r + 0.587 * parsed.g + 0.114 * parsed.b;
    return luminance < 128 ? 'dark' : 'default';
}

function resolveMermaidTheme(hostElement: HTMLElement | null): MermaidTheme {
    const editorHost = hostElement?.closest<HTMLElement>('.arkcode-markdown-editor') ?? null;
    const candidates: Array<Element | null> = [editorHost, document.body];
    for (const candidate of candidates) {
        const theme = themeFromElement(candidate);
        if (theme) {
            return theme;
        }
    }
    return 'default';
}

function removeTemporaryElement(id: string): void {
    const element = document.getElementById(id);
    if (element) {
        element.remove();
    }
}

function cacheKey(theme: MermaidTheme, code: string): string {
    return `${theme}\u0000${code}`;
}

function cacheSvg(key: string, svg: string): void {
    if (mermaidCache.has(key)) {
        mermaidCache.delete(key);
    }
    mermaidCache.set(key, svg);
    while (mermaidCache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = mermaidCache.keys().next().value;
        if (oldestKey === undefined) {
            break;
        }
        mermaidCache.delete(oldestKey);
    }
}

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
    const result = mermaidRenderQueue.then(task, task);
    mermaidRenderQueue = result.then(() => undefined, () => undefined);
    return result;
}

function requestMermaidSvg(theme: MermaidTheme, code: string): Promise<string> {
    const key = cacheKey(theme, code);
    const cached = mermaidCache.get(key);
    if (cached !== undefined) {
        return Promise.resolve(cached);
    }
    return enqueueMermaidRender(async () => {
        const cachedAfterWait = mermaidCache.get(key);
        if (cachedAfterWait !== undefined) {
            return cachedAfterWait;
        }
        mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme,
            suppressErrorRendering: true
        });
        const id = `arkcode-mermaid-${++mermaidIdCounter}`;
        try {
            const result = await mermaid.render(id, code);
            cacheSvg(key, result.svg);
            return result.svg;
        } catch (error) {
            removeTemporaryElement(id);
            removeTemporaryElement('d' + id);
            throw error;
        }
    });
}

export function MermaidDiagram(props: { code: string }): React.ReactElement {
    const { code } = props;
    const hostRef = React.useRef<HTMLDivElement>(null);
    const [state, setState] = React.useState<MermaidDiagramState>({});

    React.useEffect(() => {
        let cancelled = false;
        setState({});
        const theme = resolveMermaidTheme(hostRef.current);
        requestMermaidSvg(theme, code).then(
            svg => {
                if (!cancelled) {
                    setState({ svg });
                }
            },
            error => {
                if (!cancelled) {
                    setState({ error: error instanceof Error ? error.message : String(error) });
                }
            }
        );
        return () => {
            cancelled = true;
        };
    }, [code]);

    let content: React.ReactNode;
    if (state.error !== undefined) {
        content = (
            <div className='arkcode-markdown-mermaid-error' role='alert'>
                <div className='arkcode-markdown-mermaid-error-title'>Mermaid diagram could not be rendered</div>
                <div className='arkcode-markdown-mermaid-error-message'>{state.error}</div>
                <pre><code>{code}</code></pre>
            </div>
        );
    } else if (state.svg !== undefined) {
        content = <div className='arkcode-markdown-mermaid-diagram' dangerouslySetInnerHTML={{ __html: state.svg }} />;
    } else {
        content = <div className='arkcode-markdown-mermaid-loading'>Rendering Mermaid diagram…</div>;
    }

    return (
        <div ref={hostRef} className='arkcode-markdown-mermaid'>
            {content}
        </div>
    );
}
