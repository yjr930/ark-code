export const browserServicePath = '/services/arkcode-browser';
export const BrowserService = Symbol('BrowserService');

export interface BrowserViewportBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface BrowserTab {
    id: string;
    title: string;
    url: string;
    favicon?: string;
    isLoading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    isAudible: boolean;
    isMuted: boolean;
}

export interface BrowserDownload {
    id: string;
    fileName: string;
    receivedBytes: number;
    totalBytes: number;
    state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}

export interface BrowserState {
    tabs: BrowserTab[];
    activeTabId?: string;
    downloads: BrowserDownload[];
    visible: boolean;
}

export interface BrowserClient {
    onStateChanged(state: BrowserState): void;
}

export interface BrowserService {
    getState(): Promise<BrowserState>;
    createTab(url?: string): Promise<BrowserState>;
    closeTab(tabId: string): Promise<BrowserState>;
    activateTab(tabId: string): Promise<BrowserState>;
    navigate(tabId: string, url: string): Promise<BrowserState>;
    goBack(tabId: string): Promise<BrowserState>;
    goForward(tabId: string): Promise<BrowserState>;
    reload(tabId: string): Promise<BrowserState>;
    stop(tabId: string): Promise<BrowserState>;
    setMuted(tabId: string, muted: boolean): Promise<BrowserState>;
    setZoomFactor(tabId: string, factor: number): Promise<void>;
    openDevTools(tabId: string): Promise<void>;
    setBounds(bounds: BrowserViewportBounds): Promise<void>;
    setVisible(visible: boolean): Promise<BrowserState>;
}
