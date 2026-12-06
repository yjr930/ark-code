import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import { BrowserService, BrowserState, BrowserTab, BrowserViewportBounds } from '../common/browser-protocol';
import { BrowserFrontendState } from './browser-frontend-state';

const DEFAULT_HOME_PAGE = 'https://www.bing.com/';

@injectable()
export class BrowserApp implements AppContribution {
    readonly id = 'browser';
    readonly label = 'Browser';
    readonly iconClass = 'codicon codicon-globe';
    readonly area = 'full';
    readonly order = 40;

    @inject(BrowserService)
    protected readonly browserService: BrowserService;

    @inject(BrowserFrontendState)
    protected readonly browserState: BrowserFrontendState;

    activate(): void {
        void this.browserService.setVisible(true);
    }

    deactivate(): void {
        void this.browserService.setVisible(false);
    }

    render(): React.ReactNode {
        return <BrowserChrome service={this.browserService} state={this.browserState} />;
    }
}

interface BrowserChromeProps {
    service: BrowserService;
    state: BrowserFrontendState;
}

const BrowserChrome: React.FC<BrowserChromeProps> = ({ service, state }) => {
    const [browserState, setBrowserState] = React.useState<BrowserState>(state.current);
    const [address, setAddress] = React.useState('');
    const viewportRef = React.useRef<HTMLDivElement>(null);

    const activeTab = browserState.tabs.find(tab => tab.id === browserState.activeTabId);

    React.useEffect(() => {
        const disposable = state.onDidChange(next => setBrowserState(next));
        void service.getState().then(next => {
            state.onStateChanged(next);
            if (next.tabs.length === 0) {
                void service.createTab(DEFAULT_HOME_PAGE);
            }
        });
        return () => disposable.dispose();
    }, [service, state]);

    React.useEffect(() => {
        setAddress(activeTab?.url ?? '');
    }, [activeTab?.id, activeTab?.url]);

    React.useLayoutEffect(() => {
        const viewport = viewportRef.current;
        if (!viewport) {
            return undefined;
        }
        let frame: number | undefined;
        const updateBounds = (): void => {
            if (frame !== undefined) {
                window.cancelAnimationFrame(frame);
            }
            frame = window.requestAnimationFrame(() => {
                const rect = viewport.getBoundingClientRect();
                const bounds: BrowserViewportBounds = {
                    x: Math.round(rect.x),
                    y: Math.round(rect.y),
                    width: Math.max(0, Math.round(rect.width)),
                    height: Math.max(0, Math.round(rect.height)),
                };
                void service.setBounds(bounds);
            });
        };
        const observer = new ResizeObserver(updateBounds);
        observer.observe(viewport);
        window.addEventListener('resize', updateBounds);
        updateBounds();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', updateBounds);
            if (frame !== undefined) {
                window.cancelAnimationFrame(frame);
            }
        };
    }, [service]);

    const navigate = (event: React.FormEvent): void => {
        event.preventDefault();
        if (activeTab) {
            void service.navigate(activeTab.id, normalizeAddress(address));
        }
    };

    return (
        <div className='arkcode-browser-shell'>
            <div className='arkcode-browser-tabs'>
                {browserState.tabs.map(tab => (
                    <BrowserTabButton
                        key={tab.id}
                        tab={tab}
                        active={tab.id === browserState.activeTabId}
                        onActivate={() => void service.activateTab(tab.id)}
                        onClose={() => void service.closeTab(tab.id)}
                    />
                ))}
                <button className='arkcode-browser-new-tab' type='button' title='New tab' onClick={() => void service.createTab(DEFAULT_HOME_PAGE)}>
                    <i className='codicon codicon-add' aria-hidden='true' />
                </button>
            </div>
            <form className='arkcode-browser-toolbar' onSubmit={navigate}>
                <button type='button' title='Back' disabled={!activeTab?.canGoBack} onClick={() => activeTab && void service.goBack(activeTab.id)}>
                    <i className='codicon codicon-arrow-left' aria-hidden='true' />
                </button>
                <button type='button' title='Forward' disabled={!activeTab?.canGoForward} onClick={() => activeTab && void service.goForward(activeTab.id)}>
                    <i className='codicon codicon-arrow-right' aria-hidden='true' />
                </button>
                <button type='button' title={activeTab?.isLoading ? 'Stop' : 'Reload'} onClick={() => activeTab && void (activeTab.isLoading ? service.stop(activeTab.id) : service.reload(activeTab.id))}>
                    <i className={`codicon codicon-${activeTab?.isLoading ? 'debug-stop' : 'refresh'}`} aria-hidden='true' />
                </button>
                <button type='button' title='Home' onClick={() => activeTab && void service.navigate(activeTab.id, DEFAULT_HOME_PAGE)}>
                    <i className='codicon codicon-home' aria-hidden='true' />
                </button>
                <input
                    className='arkcode-browser-address'
                    aria-label='Address'
                    value={address}
                    spellCheck={false}
                    onChange={event => setAddress(event.target.value)}
                    onFocus={event => event.currentTarget.select()}
                />
                <button type='button' title={activeTab?.isMuted ? 'Unmute' : 'Mute'} onClick={() => activeTab && void service.setMuted(activeTab.id, !activeTab.isMuted)}>
                    <i className={`codicon codicon-${activeTab?.isMuted ? 'mute' : 'unmute'}`} aria-hidden='true' />
                </button>
                <button type='button' title='Developer Tools' onClick={() => activeTab && void service.openDevTools(activeTab.id)}>
                    <i className='codicon codicon-tools' aria-hidden='true' />
                </button>
                {browserState.downloads.some(download => download.state === 'progressing')
                    ? <span className='arkcode-browser-downloads' title='Downloads in progress'><i className='codicon codicon-cloud-download' aria-hidden='true' /></span>
                    : undefined}
            </form>
            <div ref={viewportRef} className='arkcode-browser-viewport' />
        </div>
    );
};

interface BrowserTabButtonProps {
    tab: BrowserTab;
    active: boolean;
    onActivate(): void;
    onClose(): void;
}

const BrowserTabButton: React.FC<BrowserTabButtonProps> = ({ tab, active, onActivate, onClose }) => (
    <div className={`arkcode-browser-tab${active ? ' active' : ''}`} role='tab' aria-selected={active} onClick={onActivate}>
        {tab.favicon ? <img src={tab.favicon} alt='' /> : <i className='codicon codicon-globe' aria-hidden='true' />}
        <span title={tab.title}>{tab.title || 'New Tab'}</span>
        {tab.isLoading ? <i className='codicon codicon-loading codicon-modifier-spin' aria-hidden='true' /> : undefined}
        <button type='button' title='Close tab' onClick={event => { event.stopPropagation(); onClose(); }}>
            <i className='codicon codicon-close' aria-hidden='true' />
        </button>
    </div>
);

function normalizeAddress(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
        return DEFAULT_HOME_PAGE;
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
        return trimmed;
    }
    if (/^[^\s]+\.[^\s]+(?:\/.*)?$/.test(trimmed)) {
        return `https://${trimmed}`;
    }
    return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}
