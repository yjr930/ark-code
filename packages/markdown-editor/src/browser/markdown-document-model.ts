import { Disposable, Emitter, Event, Resource } from '@theia/core/lib/common';
import { Saveable } from '@theia/core/lib/browser';
import { ActiveMarkdownEdit, MarkdownBlock, MarkdownEditKind, parseMarkdownBlocks } from './markdown-parser';

export class MarkdownDocumentModel implements Saveable, Disposable {
    protected sourceValue = '';
    protected savedSourceValue = '';
    protected blocksValue: MarkdownBlock[] = [];
    protected activeEditValue: ActiveMarkdownEdit | undefined;
    protected externalChangeValue = false;
    protected saving = false;
    protected readonly onDidChangeEmitter = new Emitter<void>();
    protected readonly onDirtyChangedEmitter = new Emitter<void>();
    protected readonly onContentChangedEmitter = new Emitter<void>();
    protected readonly resourceChangeDisposable: Disposable | undefined;

    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;
    readonly onDirtyChanged: Event<void> = this.onDirtyChangedEmitter.event;
    readonly onContentChanged: Event<void> = this.onContentChangedEmitter.event;

    constructor(readonly resource: Resource) {
        this.resourceChangeDisposable = resource.onDidChangeContents?.(() => {
            if (!this.saving) {
                void this.handleExternalChange();
            }
        });
    }

    get source(): string {
        return this.sourceValue;
    }

    get blocks(): readonly MarkdownBlock[] {
        return this.blocksValue;
    }

    get activeEdit(): ActiveMarkdownEdit | undefined {
        return this.activeEditValue;
    }

    get dirty(): boolean {
        return this.sourceValue !== this.savedSourceValue;
    }

    get autosaveable(): boolean {
        return this.resource.autosaveable !== false;
    }

    get readOnly(): boolean {
        return Boolean(this.resource.readOnly || !this.resource.saveContents);
    }

    get externalChange(): boolean {
        return this.externalChangeValue;
    }

    async load(): Promise<void> {
        const source = await this.resource.readContents();
        this.sourceValue = source;
        this.savedSourceValue = source;
        this.externalChangeValue = false;
        this.rebuildBlocks();
    }

    activateBlock(blockId: string): void {
        const block = this.blocksValue.find(candidate => candidate.id === blockId);
        if (!block || this.activeEditValue?.id === block.id) {
            return;
        }
        this.activeEditValue = {
            id: block.id,
            kind: 'block',
            from: block.from,
            to: block.to,
            source: block.source,
            anchorFrom: block.from,
            label: 'Markdown source'
        };
        this.onDidChangeEmitter.fire();
    }

    activateEmptyDocument(): void {
        if (this.sourceValue || this.activeEditValue) {
            return;
        }
        this.activeEditValue = {
            id: 'markdown-block:empty',
            kind: 'block',
            from: 0,
            to: 0,
            source: '',
            anchorFrom: 0,
            label: 'Markdown source'
        };
        this.onDidChangeEmitter.fire();
    }

    activateEntry(kind: Exclude<MarkdownEditKind, 'block'>, range: { from: number; to: number; anchorFrom: number }): void {
        if (range.from < 0 || range.to < range.from || range.to > this.sourceValue.length) {
            return;
        }
        if (this.activeEditValue?.kind === kind && this.activeEditValue.anchorFrom === range.anchorFrom) {
            return;
        }
        const label = kind === 'list-item' ? 'List item source' : kind === 'table-row' ? 'Table row source' : 'Table cell source';
        const hostBlock = this.blocksValue.find(block => block.from <= range.from && block.to >= range.to)
            ?? this.blocksValue.find(block => block.from <= range.anchorFrom && block.to >= range.anchorFrom);
        this.activeEditValue = {
            id: `markdown-${kind}:${range.anchorFrom}:${range.from}`,
            kind,
            from: range.from,
            to: range.to,
            source: this.sourceValue.slice(range.from, range.to),
            anchorFrom: range.anchorFrom,
            hostBlockId: hostBlock?.id,
            label
        };
        this.onDidChangeEmitter.fire();
    }

    deactivateBlock(): void {
        if (!this.activeEditValue) {
            return;
        }
        this.activeEditValue = undefined;
        this.rebuildBlocks();
        this.onDidChangeEmitter.fire();
    }

    updateActiveSource(nextBlockSource: string): void {
        const activeEdit = this.activeEditValue;
        if (!activeEdit || this.readOnly || nextBlockSource === activeEdit.source) {
            return;
        }

        const wasDirty = this.dirty;
        this.sourceValue = this.sourceValue.slice(0, activeEdit.from) + nextBlockSource + this.sourceValue.slice(activeEdit.to);
        activeEdit.to = activeEdit.from + nextBlockSource.length;
        activeEdit.source = nextBlockSource;
        this.rebuildBlocks();
        this.onContentChangedEmitter.fire();
        if (wasDirty !== this.dirty) {
            this.onDirtyChangedEmitter.fire();
        }
        this.onDidChangeEmitter.fire();
    }

    adoptSource(source: string): void {
        if (source === this.sourceValue && !this.activeEditValue) {
            return;
        }
        const wasDirty = this.dirty;
        this.sourceValue = source;
        this.activeEditValue = undefined;
        this.externalChangeValue = false;
        this.rebuildBlocks();
        this.onContentChangedEmitter.fire();
        if (wasDirty !== this.dirty) {
            this.onDirtyChangedEmitter.fire();
        }
        this.onDidChangeEmitter.fire();
    }

    markClean(): void {
        if (this.sourceValue === this.savedSourceValue && !this.externalChangeValue) {
            return;
        }
        const wasDirty = this.dirty;
        this.savedSourceValue = this.sourceValue;
        this.externalChangeValue = false;
        if (wasDirty !== this.dirty) {
            this.onDirtyChangedEmitter.fire();
        }
        this.onDidChangeEmitter.fire();
    }

    async save(): Promise<void> {
        if (!this.dirty || this.readOnly) {
            return;
        }
        const wasDirty = this.dirty;
        this.saving = true;
        try {
            await Resource.save(this.resource, {
                contentLength: this.sourceValue.length,
                content: this.sourceValue
            });
            this.savedSourceValue = this.sourceValue;
            this.externalChangeValue = false;
        } finally {
            this.saving = false;
        }
        if (wasDirty !== this.dirty) {
            this.onDirtyChangedEmitter.fire();
        }
        this.onDidChangeEmitter.fire();
    }

    async revert(): Promise<void> {
        const wasDirty = this.dirty;
        await this.load();
        this.activeEditValue = undefined;
        if (wasDirty !== this.dirty) {
            this.onDirtyChangedEmitter.fire();
        }
        this.onContentChangedEmitter.fire();
        this.onDidChangeEmitter.fire();
    }

    protected rebuildBlocks(): void {
        this.blocksValue = parseMarkdownBlocks(this.sourceValue, this.activeEditValue);
    }

    protected async handleExternalChange(): Promise<void> {
        if (this.dirty) {
            this.externalChangeValue = true;
            this.onDidChangeEmitter.fire();
            return;
        }
        await this.load();
        this.activeEditValue = undefined;
        this.onContentChangedEmitter.fire();
        this.onDidChangeEmitter.fire();
    }

    dispose(): void {
        this.resourceChangeDisposable?.dispose();
        this.resource.dispose();
        this.onDidChangeEmitter.dispose();
        this.onDirtyChangedEmitter.dispose();
        this.onContentChangedEmitter.dispose();
    }
}
