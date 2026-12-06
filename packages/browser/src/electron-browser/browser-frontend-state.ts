import { Emitter, Event } from '@theia/core';
import { injectable } from '@theia/core/shared/inversify';
import { BrowserClient, BrowserState } from '../common/browser-protocol';

@injectable()
export class BrowserFrontendState implements BrowserClient {
    protected readonly onDidChangeEmitter = new Emitter<BrowserState>();
    readonly onDidChange: Event<BrowserState> = this.onDidChangeEmitter.event;

    protected currentState: BrowserState = {
        tabs: [],
        downloads: [],
        visible: false,
    };

    get current(): BrowserState {
        return this.currentState;
    }

    onStateChanged(state: BrowserState): void {
        this.currentState = state;
        this.onDidChangeEmitter.fire(state);
    }
}
