import type { AgentsSessionOpenOptions, AgentsUiPlatform } from '../ui';

const PREFIX = 'arkcode.agents.';

/** Storage adapter shared by the Web platform and the client store. */
export const webStorage: AgentsUiPlatform['storage'] = {
    async get<T>(key: string): Promise<T | undefined> {
        const raw = localStorage.getItem(PREFIX + key);
        if (raw === null) {
            return undefined;
        }
        try {
            return JSON.parse(raw) as T;
        } catch {
            return undefined;
        }
    },
    async set<T>(key: string, value: T): Promise<void> {
        localStorage.setItem(PREFIX + key, JSON.stringify(value));
    }
};

export interface WebPlatformOptions {
    service: import('../common/agents-api').AgentsService;
    openSession(sessionId: string, options?: AgentsSessionOpenOptions, workspaceId?: string): void | Promise<void>;
    openProviderSettings?: () => void;
}

/** Browser implementation of the platform capabilities used by the shared interface. */
export function createWebPlatform(platform: WebPlatformOptions): AgentsUiPlatform {
    return {
        async openFile(path: string): Promise<void> {
            window.dispatchEvent(new CustomEvent('arkcode-agents-preview', { detail: { path } }));
        },
        openSession: (sessionId, options, workspaceId) => Promise.resolve(platform.openSession(sessionId, options, workspaceId)),
        ...(platform.openProviderSettings ? { openProviderSettings: platform.openProviderSettings } : {}),
        copyText: text => navigator.clipboard.writeText(text),
        storage: webStorage,
        async resolveFileLinks(paths, basePath) {
            return platform.service.resolveFileLinks(paths, basePath);
        },
        getTheme(): 'light' | 'dark' {
            // The browser shell has one dark appearance until the runtime exposes
            // an appearance setting. Mixing the operating-system light palette
            // with the dark shell leaves the navigation and conversation colors
            // from two different themes.
            return 'dark';
        }
    };
}
