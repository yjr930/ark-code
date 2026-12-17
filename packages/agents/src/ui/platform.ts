import * as React from 'react';
import type { ReferenceRange } from '@arkcode/references';
import type { AgentsService } from '../common/agents-api';

/** A file link resolved by the host for the current workspace. */
export interface AgentsFileLink {
    input: string;
    path: string;
    type: 'file' | 'directory';
    absolutePath?: string;
}

/** Location inside an opened file that the editor should reveal after activation. */
export interface AgentsFileRevealTarget {
    range?: ReferenceRange;
    blockId?: string;
    quote?: string;
}

export interface AgentsSessionOpenOptions {
    message?: string;
    leafEntryId?: string;
    /** Transient quote highlight applied when the session opens; it is not stored in history. */
    highlight?: string;
}

/**
 * Capabilities the desktop shell and the Web shell provide to the shared interface.
 * Shared components never touch window, document, clipboard, storage or file APIs directly.
 */
export interface AgentsUiPlatform {
    openFile(path: string, target?: AgentsFileRevealTarget): Promise<void>;
    openSession(id: string, options?: AgentsSessionOpenOptions, workspaceId?: string): Promise<void>;
    /** Opens the provider section of Settings; used by credential errors. */
    openProviderSettings?(): void;
    copyText(text: string): Promise<void>;
    storage: {
        get<T>(key: string): Promise<T | undefined>;
        set<T>(key: string, value: T): Promise<void>;
    };
    resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: AgentsFileLink[] }>;
    getTheme(): 'light' | 'dark';
}

export interface AgentsUiRuntime {
    service: AgentsService;
    platform: AgentsUiPlatform;
}

export const AgentsUiContext = React.createContext<AgentsUiRuntime | undefined>(undefined);

export function AgentsUiProvider(props: { runtime: AgentsUiRuntime; children?: React.ReactNode }): React.ReactElement {
    return React.createElement(AgentsUiContext.Provider, { value: props.runtime }, props.children);
}

export function useAgentsUi(): AgentsUiRuntime {
    const runtime = React.useContext(AgentsUiContext);
    if (!runtime) {
        throw new Error('Agents UI components must be rendered inside AgentsUiProvider.');
    }
    return runtime;
}

/** Read a persisted interface value; storage failures fall back to the default. */
export async function readStored<T>(platform: AgentsUiPlatform, key: string, fallback: T): Promise<T> {
    try {
        const value = await platform.storage.get<T>(key);
        return value === undefined ? fallback : value;
    } catch {
        return fallback;
    }
}

export async function writeStored<T>(platform: AgentsUiPlatform, key: string, value: T): Promise<void> {
    try {
        await platform.storage.set(key, value);
    } catch {
        // Draft persistence is best effort; typing must not fail because storage is unavailable.
    }
}
