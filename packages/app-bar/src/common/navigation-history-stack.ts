/** One entry of the unified navigation history. */
export interface NavigationHistoryEntry {
    /** Id of the app contribution that renders the entry. */
    appId: string;
    /** State that the app restores when the entry becomes current again. */
    state?: unknown;
}

/** Deep comparison key of one entry; object keys are sorted so equal states serialize equally. */
export function serializeNavigationEntry(entry: NavigationHistoryEntry): string {
    return `${entry.appId}:${stableSerialize(entry.state)}`;
}

export function sameNavigationEntry(left: NavigationHistoryEntry, right: NavigationHistoryEntry): boolean {
    return serializeNavigationEntry(left) === serializeNavigationEntry(right);
}

function stableSerialize(value: unknown): string {
    if (value === undefined) {
        return 'undefined';
    }
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value) ?? String(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(item => stableSerialize(item)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(',')}}`;
}

function normalizeEntry(entry: NavigationHistoryEntry): NavigationHistoryEntry {
    return entry.state === undefined ? { appId: entry.appId } : { appId: entry.appId, state: entry.state };
}

/**
 * Pure stack of navigation entries with a pointer, bounded depth and consecutive deduplication.
 *
 * The stack has no Theia dependency, so build scripts and tests can exercise the semantics directly.
 */
export class NavigationHistoryStack {
    protected readonly maxDepth: number;
    protected items: NavigationHistoryEntry[] = [];
    protected pointer = -1;

    constructor(maxDepth = 50) {
        this.maxDepth = Math.max(1, Math.floor(maxDepth));
    }

    get entries(): readonly NavigationHistoryEntry[] {
        return this.items;
    }

    get index(): number {
        return this.pointer;
    }

    get current(): NavigationHistoryEntry | undefined {
        return this.pointer >= 0 ? this.items[this.pointer] : undefined;
    }

    get canGoBack(): boolean {
        return this.pointer > 0;
    }

    get canGoForward(): boolean {
        return this.pointer >= 0 && this.pointer < this.items.length - 1;
    }

    /** Seeds the first entry. Returns false when the stack already has an entry. */
    initialize(entry: NavigationHistoryEntry): boolean {
        if (this.items.length > 0) {
            return false;
        }
        this.items = [normalizeEntry(entry)];
        this.pointer = 0;
        return true;
    }

    push(entry: NavigationHistoryEntry): boolean {
        const normalized = normalizeEntry(entry);
        const current = this.current;
        if (current && sameNavigationEntry(current, normalized)) {
            return false;
        }
        if (this.pointer < this.items.length - 1) {
            this.items = this.items.slice(0, this.pointer + 1);
        }
        this.items.push(normalized);
        if (this.items.length > this.maxDepth) {
            this.items.splice(0, this.items.length - this.maxDepth);
        }
        this.pointer = this.items.length - 1;
        return true;
    }

    /** Replaces the current entry without trimming forward entries. */
    replace(entry: NavigationHistoryEntry): boolean {
        const normalized = normalizeEntry(entry);
        if (this.pointer < 0) {
            this.items = [normalized];
            this.pointer = 0;
            return true;
        }
        const current = this.current;
        if (current && sameNavigationEntry(current, normalized)) {
            return false;
        }
        this.items[this.pointer] = normalized;
        return true;
    }

    /** Entry at the offset from the pointer without moving the pointer. */
    peek(offset: number): NavigationHistoryEntry | undefined {
        const target = this.pointer + offset;
        return target >= 0 && target < this.items.length ? this.items[target] : undefined;
    }

    /**
     * Removes the entry at the index and returns whether the index was in range. Removing an entry
     * before the pointer decreases the pointer, and removing the current entry keeps the pointer on
     * the entry that follows it.
     */
    removeAt(index: number): boolean {
        if (index < 0 || index >= this.items.length) {
            return false;
        }
        this.items.splice(index, 1);
        if (index < this.pointer) {
            this.pointer -= 1;
        }
        if (this.pointer > this.items.length - 1) {
            this.pointer = this.items.length - 1;
        }
        return true;
    }

    /** Moves the pointer by the offset and returns the entry that becomes current. */
    step(offset: number): NavigationHistoryEntry | undefined {
        const target = this.pointer + offset;
        if (target < 0 || target >= this.items.length) {
            return undefined;
        }
        this.pointer = target;
        return this.items[target];
    }
}
