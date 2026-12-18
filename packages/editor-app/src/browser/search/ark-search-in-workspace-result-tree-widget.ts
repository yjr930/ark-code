import { CancellationToken, CancellationTokenSource } from '@theia/core';
import { ContextMenuRenderer, TreeModel, TreeNode, TreeProps } from '@theia/core/lib/browser';
import { createTreeContainer } from '@theia/core/lib/browser/tree/tree-container';
import { Disposable } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { EditorDecoration, EditorWidget } from '@theia/editor/lib/browser';
import { FileSearchService } from '@theia/file-search/lib/common/file-search-service';
import {
    SearchInWorkspaceResultTreeWidget,
    SearchInWorkspaceFileNode,
    SearchInWorkspaceResultLineNode
} from '@theia/search-in-workspace/lib/browser/search-in-workspace-result-tree-widget';
import {
    SearchInWorkspaceOptions,
    SearchInWorkspaceResult,
    SearchMatch
} from '@theia/search-in-workspace/lib/common/search-in-workspace-interface';

interface ArkSearchMatch extends SearchMatch {
    arkNameMatch?: boolean;
}

interface ArkSearchInWorkspaceResult extends SearchInWorkspaceResult {
    arkNameMatch?: boolean;
    matches: ArkSearchMatch[];
}

type ArkSearchLineNode = SearchInWorkspaceResultLineNode & { arkNameMatch?: boolean };

interface NameMatchCandidate {
    root: string;
    fileUri: string;
    lineText: string;
    character: number;
    length: number;
    priority: number;
    sortKey: string;
}

function isSyntheticLineNode(node: TreeNode | undefined): node is ArkSearchLineNode {
    return !!node && SearchInWorkspaceResultLineNode.is(node) && (node as ArkSearchLineNode).arkNameMatch === true;
}

function isSyntheticResult(result: SearchInWorkspaceResult): result is ArkSearchInWorkspaceResult {
    return (result as ArkSearchInWorkspaceResult).arkNameMatch === true
        || result.matches.some(match => (match as ArkSearchMatch).arkNameMatch === true);
}

const NAME_MATCH_SCAN_LIMIT = 1000;
const NAME_MATCH_RESULT_LIMIT = 200;

/**
 * Search result tree that adds file name and directory path matches from the file search index
 * to the content matches produced by the search in workspace service.
 */
@injectable()
export class ArkSearchInWorkspaceResultTreeWidget extends SearchInWorkspaceResultTreeWidget {
    protected readonly fileSearchService: FileSearchService;
    protected nameSearchGeneration = 0;
    protected nameSearchCancelIndicator: CancellationTokenSource | undefined;
    protected contentSearchCompletedGeneration = -1;

    constructor(
        @inject(TreeProps) props: TreeProps,
        @inject(TreeModel) model: TreeModel,
        @inject(ContextMenuRenderer) contextMenuRenderer: ContextMenuRenderer,
        @inject(FileSearchService) fileSearchService: FileSearchService
    ) {
        super(props, model, contextMenuRenderer);
        this.fileSearchService = fileSearchService;
        this.toDispose.push(Disposable.create(() => {
            this.nameSearchGeneration++;
            this.cancelNameSearch();
        }));
    }

    async search(searchTerm: string, searchOptions: SearchInWorkspaceOptions): Promise<void> {
        this.nameSearchGeneration++;
        const generation = this.nameSearchGeneration;
        this.cancelNameSearch();

        const query = searchTerm.trim();
        const optionsSnapshot: SearchInWorkspaceOptions = {
            ...searchOptions,
            include: searchOptions.include ? [...searchOptions.include] : undefined,
            exclude: searchOptions.exclude ? [...searchOptions.exclude] : undefined
        };

        const contentSearch = super.search(searchTerm, searchOptions);

        if (query !== '') {
            const contentCancelIndicator = this.cancelIndicator;
            if (contentCancelIndicator) {
                contentCancelIndicator.token.onCancellationRequested(() => {
                    if (generation === this.nameSearchGeneration && this.contentSearchCompletedGeneration !== generation) {
                        this.cancelNameSearch();
                    }
                });
            }
            const source = new CancellationTokenSource();
            this.nameSearchCancelIndicator = source;
            void this.searchNameMatches(query, searchTerm, optionsSnapshot, generation, source, source.token);
        }

        await contentSearch;
    }

    protected handleSearchCompleted(cancelIndicator?: CancellationTokenSource): void {
        if (cancelIndicator && this.cancelIndicator === cancelIndicator) {
            this.contentSearchCompletedGeneration = this.nameSearchGeneration;
        }
        super.handleSearchCompleted(cancelIndicator);
    }

    protected appendToResultTree(result: SearchInWorkspaceResult): void {
        if (isSyntheticResult(result)) {
            if (!this.canAppendSyntheticResult(result)) {
                return;
            }
            super.appendToResultTree(result);
            return;
        }
        this.removeSyntheticNodesForFile(result.fileUri);
        super.appendToResultTree(result);
    }

    protected async doOpen(node: SearchInWorkspaceResultLineNode, asDiffWidget = false, preview = false): Promise<EditorWidget> {
        if (isSyntheticLineNode(node)) {
            return this.editorManager.open(new URI(node.fileUri), {
                mode: preview ? 'reveal' : 'activate',
                preview
            });
        }
        return super.doOpen(node, asDiffWidget, preview);
    }

    protected async replaceResult(node: TreeNode, replaceOne: boolean, replacementText: string): Promise<void> {
        if (isSyntheticLineNode(node)) {
            return;
        }
        if (SearchInWorkspaceFileNode.is(node)) {
            const children = node.children;
            if (children.length > 0 && children.every(child => isSyntheticLineNode(child))) {
                return;
            }
            const contentChildren = children.filter(child => !isSyntheticLineNode(child));
            if (contentChildren.length === 0) {
                return;
            }
            if (contentChildren.length !== children.length) {
                node.children = contentChildren;
                try {
                    await super.replaceResult(node, replaceOne, replacementText);
                } finally {
                    node.children = children;
                }
                return;
            }
        }
        return super.replaceResult(node, replaceOne, replacementText);
    }

    protected createEditorDecorations(resultNode: SearchInWorkspaceFileNode | undefined): EditorDecoration[] {
        if (!resultNode) {
            return super.createEditorDecorations(resultNode);
        }
        const contentChildren = resultNode.children.filter(child => !isSyntheticLineNode(child));
        if (contentChildren.length === resultNode.children.length) {
            return super.createEditorDecorations(resultNode);
        }
        if (contentChildren.length === 0) {
            return [];
        }
        return super.createEditorDecorations({ ...resultNode, children: contentChildren });
    }

    protected cancelNameSearch(): void {
        const source = this.nameSearchCancelIndicator;
        this.nameSearchCancelIndicator = undefined;
        if (source) {
            source.dispose();
        }
    }

    protected isNameSearchCurrent(
        generation: number,
        rawSearchTerm: string,
        source: CancellationTokenSource,
        token: CancellationToken
    ): boolean {
        return generation === this.nameSearchGeneration
            && this.searchTerm === rawSearchTerm
            && !token.isCancellationRequested
            && this.nameSearchCancelIndicator === source;
    }

    protected async searchNameMatches(
        query: string,
        rawSearchTerm: string,
        searchOptions: SearchInWorkspaceOptions,
        generation: number,
        source: CancellationTokenSource,
        token: CancellationToken
    ): Promise<void> {
        try {
            const roots = this.workspaceService.tryGetRoots();
            const rootUris = roots.map(root => root.resource.toString());
            if (rootUris.length === 0) {
                return;
            }

            let fileUris: string[];
            try {
                fileUris = await this.fileSearchService.find(query, {
                    rootUris,
                    fuzzyMatch: false,
                    limit: NAME_MATCH_SCAN_LIMIT,
                    useGitIgnore: !searchOptions.includeIgnored
                }, token);
            } catch {
                return;
            }

            if (!this.isNameSearchCurrent(generation, rawSearchTerm, source, token)) {
                return;
            }
            if (!Array.isArray(fileUris) || fileUris.length === 0) {
                return;
            }

            const candidates = this.collectNameMatchCandidates(fileUris, query, searchOptions, source, token);
            if (!this.isNameSearchCurrent(generation, rawSearchTerm, source, token)) {
                return;
            }
            if (candidates.length === 0) {
                return;
            }

            const remaining = this.getRemainingNameMatchResultCount(searchOptions);
            if (remaining <= 0) {
                return;
            }

            let added = 0;
            for (const candidate of candidates) {
                if (added >= remaining) {
                    break;
                }
                if (!this.isNameSearchCurrent(generation, rawSearchTerm, source, token)) {
                    return;
                }
                const match: ArkSearchMatch = {
                    line: 1,
                    character: candidate.character,
                    length: candidate.length,
                    lineText: candidate.lineText,
                    arkNameMatch: true
                };
                const result: ArkSearchInWorkspaceResult = {
                    root: candidate.root,
                    fileUri: candidate.fileUri,
                    matches: [match],
                    arkNameMatch: true
                };
                if (!this.canAppendSyntheticResult(result)) {
                    continue;
                }
                this.appendToResultTree(result);
                added++;
            }

            if (added > 0 && this.isNameSearchCurrent(generation, rawSearchTerm, source, token)) {
                this.sortResultTree();
                await this.refreshModelChildren();
            }
        } finally {
            if (this.nameSearchCancelIndicator === source) {
                this.nameSearchCancelIndicator = undefined;
            }
            source.dispose();
        }
    }

    protected collectNameMatchCandidates(
        fileUris: string[],
        query: string,
        searchOptions: SearchInWorkspaceOptions,
        source: CancellationTokenSource,
        token: CancellationToken
    ): NameMatchCandidate[] {
        const matchCase = !!searchOptions.matchCase;
        const normalizedQuery = query.replace(/\\/g, '/');
        const tokens = normalizedQuery.split(/\s+/).filter(token => token.length > 0);
        if (tokens.length === 0) {
            return [];
        }
        const excludePatterns = this.getExcludeGlobs(searchOptions.exclude, !searchOptions.includeIgnored);
        const includePatterns = searchOptions.include || [];
        const seen = new Set<string>();
        const candidates: NameMatchCandidate[] = [];

        for (const fileUriString of fileUris) {
            if (this.nameSearchCancelIndicator !== source || token.isCancellationRequested) {
                return [];
            }
            if (typeof fileUriString !== 'string' || fileUriString.length === 0) {
                continue;
            }
            let uri: URI;
            try {
                uri = new URI(fileUriString);
            } catch {
                continue;
            }
            if (excludePatterns.length > 0 && this.inPatternList(uri, excludePatterns)) {
                continue;
            }
            if (includePatterns.length > 0 && !this.inPatternList(uri, includePatterns)) {
                continue;
            }
            const rootUri = this.workspaceService.getWorkspaceRootUri(uri);
            if (!rootUri) {
                continue;
            }
            const relativePath = rootUri.relative(uri);
            if (!relativePath) {
                continue;
            }
            const lineText = relativePath.fsPath();
            if (!lineText) {
                continue;
            }
            const haystack = lineText.replace(/\\/g, '/');
            if (!tokens.every(tokenText => containsText(haystack, tokenText, matchCase))) {
                continue;
            }
            const located = locateMatchText(haystack, normalizedQuery, tokens, matchCase);
            if (!located) {
                continue;
            }
            const slashIndex = haystack.lastIndexOf('/');
            const basename = slashIndex >= 0 ? haystack.slice(slashIndex + 1) : haystack;
            const basenameMatches = tokens.every(tokenText => containsText(basename, tokenText, matchCase));
            const key = uri.toString();
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            candidates.push({
                root: rootUri.toString(),
                fileUri: key,
                lineText,
                character: located.index + 1,
                length: located.length,
                priority: basenameMatches ? 0 : 1,
                sortKey: lineText.toLowerCase()
            });
        }

        candidates.sort((left, right) => left.priority - right.priority
            || left.sortKey.localeCompare(right.sortKey)
            || left.fileUri.localeCompare(right.fileUri));
        return candidates;
    }

    protected getRemainingNameMatchResultCount(searchOptions: SearchInWorkspaceOptions): number {
        const maxResults = searchOptions.maxResults;
        if (typeof maxResults !== 'number' || maxResults <= 0) {
            return NAME_MATCH_RESULT_LIMIT;
        }
        const contentCount = this.countContentResults();
        return Math.min(NAME_MATCH_RESULT_LIMIT, Math.max(0, maxResults - contentCount));
    }

    protected countContentResults(): number {
        let count = 0;
        for (const rootFolder of this.resultTree.values()) {
            for (const fileNode of rootFolder.children) {
                for (const lineNode of fileNode.children) {
                    if (!isSyntheticLineNode(lineNode)) {
                        count++;
                    }
                }
            }
        }
        return count;
    }

    protected canAppendSyntheticResult(result: SearchInWorkspaceResult): boolean {
        const fileNodes = this.findFileNodesByFileUri(result.fileUri);
        for (const fileNode of fileNodes) {
            if (fileNode.children.some(child => !isSyntheticLineNode(child))) {
                return false;
            }
            if (fileNode.children.length > 0) {
                return false;
            }
        }
        return true;
    }

    protected findFileNodesByFileUri(fileUri: string): SearchInWorkspaceFileNode[] {
        const nodes: SearchInWorkspaceFileNode[] = [];
        for (const rootFolder of this.resultTree.values()) {
            for (const fileNode of rootFolder.children) {
                if (fileNode.fileUri === fileUri && !nodes.includes(fileNode)) {
                    nodes.push(fileNode);
                }
            }
        }
        if (nodes.length > 0) {
            return nodes;
        }
        let normalized: string;
        try {
            normalized = new URI(fileUri).withScheme('file').toString();
        } catch {
            return nodes;
        }
        for (const rootFolder of this.resultTree.values()) {
            for (const fileNode of rootFolder.children) {
                if (fileNode.fileUri === normalized && !nodes.includes(fileNode)) {
                    nodes.push(fileNode);
                }
            }
        }
        return nodes;
    }

    protected removeSyntheticNodesForFile(fileUri: string): void {
        const fileNodes = [...this.findFileNodesByFileUri(fileUri)];
        for (const fileNode of fileNodes) {
            const syntheticCount = fileNode.children.filter(child => isSyntheticLineNode(child)).length;
            if (syntheticCount === 0) {
                continue;
            }
            const contentChildren = fileNode.children.filter(child => !isSyntheticLineNode(child));
            if (contentChildren.length > 0) {
                fileNode.children = contentChildren;
                continue;
            }
            const rootFolder = fileNode.parent;
            const index = rootFolder.children.indexOf(fileNode);
            if (index >= 0) {
                rootFolder.children.splice(index, 1);
            }
            if (rootFolder.children.length === 0) {
                for (const [rootKey, folder] of [...this.resultTree.entries()]) {
                    if (folder === rootFolder) {
                        this.resultTree.delete(rootKey);
                        break;
                    }
                }
            }
        }
    }
}

function containsText(haystack: string, needle: string, matchCase: boolean): boolean {
    if (matchCase) {
        return haystack.includes(needle);
    }
    return haystack.toLowerCase().includes(needle.toLowerCase());
}

function locateMatchText(
    haystack: string,
    query: string,
    tokens: string[],
    matchCase: boolean
): { index: number; length: number } | undefined {
    const searchable = matchCase ? haystack : haystack.toLowerCase();
    const fullQuery = matchCase ? query : query.toLowerCase();
    let index = searchable.indexOf(fullQuery);
    if (index >= 0) {
        return { index, length: query.length };
    }
    for (const token of tokens) {
        const tokenText = matchCase ? token : token.toLowerCase();
        index = searchable.indexOf(tokenText);
        if (index >= 0) {
            return { index, length: token.length };
        }
    }
    return undefined;
}

export function createArkSearchInWorkspaceResultTreeWidget(parent: interfaces.Container): ArkSearchInWorkspaceResultTreeWidget {
    const child = createTreeContainer(parent, {
        widget: ArkSearchInWorkspaceResultTreeWidget,
        props: {
            contextMenuPath: SearchInWorkspaceResultTreeWidget.Menus.BASE,
            multiSelect: true,
            globalSelection: true
        }
    });
    return child.get(ArkSearchInWorkspaceResultTreeWidget);
}
