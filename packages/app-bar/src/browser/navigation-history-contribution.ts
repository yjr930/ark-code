import { Command, CommandContribution, CommandRegistry, DisposableCollection } from '@theia/core';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    NAVIGATION_BACK_COMMAND_ID,
    NAVIGATION_BACK_WINDOW_EVENT,
    NAVIGATION_FORWARD_COMMAND_ID,
    NAVIGATION_FORWARD_WINDOW_EVENT,
    NavigationDirection
} from '../common/navigation-events';
import { NavigationHistoryService } from './navigation-history-service';

/** Theia editor navigation command ids whose default handlers walk Theia's separate location stack. */
const TEXT_EDITOR_BACK_COMMAND_ID = 'textEditor.commands.go.back';
const TEXT_EDITOR_FORWARD_COMMAND_ID = 'textEditor.commands.go.forward';

/** Mouse buttons that browsers reserve for back and forward. */
const MOUSE_BACK_BUTTON = 3;
const MOUSE_FORWARD_BUTTON = 4;

/** Same physical press may arrive as an Electron app-command and as a DOM mouseup within this window. */
const CROSS_SOURCE_DEDUPE_MS = 250;

const NAVIGATION_BACK_COMMAND: Command = {
    id: NAVIGATION_BACK_COMMAND_ID,
    label: 'Back'
};

const NAVIGATION_FORWARD_COMMAND: Command = {
    id: NAVIGATION_FORWARD_COMMAND_ID,
    label: 'Forward'
};

interface WindowEventCoreApi {
    onWindowEvent(event: string, handler: () => void): { dispose(): void };
}

interface NavigationTrigger {
    direction: NavigationDirection;
    source: 'dom' | 'electron';
    at: number;
}

/**
 * Frontend input for the unified navigation history.
 *
 * Mouse side buttons arrive as DOM mouseup events with button 3 and 4 on every platform. On Windows and
 * Linux the Electron main process also forwards the window app-command through the Theia window-event
 * bridge; the same physical press that arrives from both sources is applied once.
 */
@injectable()
export class NavigationHistoryContribution implements FrontendApplicationContribution, CommandContribution {
    @inject(NavigationHistoryService)
    protected readonly history: NavigationHistoryService;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    protected readonly toDispose = new DisposableCollection();
    protected lastTrigger: NavigationTrigger | undefined;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(NAVIGATION_BACK_COMMAND, {
            execute: () => this.back()
        });
        commands.registerCommand(NAVIGATION_FORWARD_COMMAND, {
            execute: () => this.forward()
        });
    }

    onStart(): void {
        // CommandRegistry.onStart runs before this contribution's onStart, so registerHandler
        // unshifts these handlers ahead of Theia's own EditorNavigationContribution handlers.
        // isEnabled stays true so execution stays inside the unified history and cannot fall
        // through to Theia's separate editor location stack when the unified history cannot move.
        this.toDispose.push(this.commands.registerHandler(TEXT_EDITOR_BACK_COMMAND_ID, {
            execute: () => {
                void this.history.back();
            },
            isEnabled: () => true
        }));
        this.toDispose.push(this.commands.registerHandler(TEXT_EDITOR_FORWARD_COMMAND_ID, {
            execute: () => {
                void this.history.forward();
            },
            isEnabled: () => true
        }));
        window.addEventListener('mousedown', this.onMouseDown, true);
        window.addEventListener('mouseup', this.onMouseUp, true);
        window.addEventListener('auxclick', this.onAuxClick, true);
        this.toDispose.push({
            dispose: () => {
                window.removeEventListener('mousedown', this.onMouseDown, true);
                window.removeEventListener('mouseup', this.onMouseUp, true);
                window.removeEventListener('auxclick', this.onAuxClick, true);
            }
        });
        const core = (window as typeof window & { electronTheiaCore?: WindowEventCoreApi }).electronTheiaCore;
        if (core?.onWindowEvent) {
            this.toDispose.push(core.onWindowEvent(NAVIGATION_BACK_WINDOW_EVENT, () => this.trigger('back', 'electron')));
            this.toDispose.push(core.onWindowEvent(NAVIGATION_FORWARD_WINDOW_EVENT, () => this.trigger('forward', 'electron')));
        }
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    protected async back(): Promise<void> {
        await this.history.back();
    }

    protected async forward(): Promise<void> {
        await this.history.forward();
    }

    protected readonly onMouseDown = (event: MouseEvent): void => {
        if (isNavigationButton(event)) {
            stopNavigationEvent(event);
        }
    };

    protected readonly onMouseUp = (event: MouseEvent): void => {
        if (!isNavigationButton(event)) {
            return;
        }
        stopNavigationEvent(event);
        this.trigger(event.button === MOUSE_BACK_BUTTON ? 'back' : 'forward', 'dom');
    };

    protected readonly onAuxClick = (event: MouseEvent): void => {
        if (isNavigationButton(event)) {
            stopNavigationEvent(event);
        }
    };

    protected trigger(direction: NavigationDirection, source: 'dom' | 'electron'): void {
        const now = Date.now();
        const last = this.lastTrigger;
        if (last && last.direction === direction && last.source !== source && now - last.at < CROSS_SOURCE_DEDUPE_MS) {
            return;
        }
        this.lastTrigger = { direction, source, at: now };
        if (direction === 'back') {
            void this.back();
        } else {
            void this.forward();
        }
    }
}

function isNavigationButton(event: MouseEvent): boolean {
    return event.button === MOUSE_BACK_BUTTON || event.button === MOUSE_FORWARD_BUTTON;
}

/**
 * Stop the side-button event in the window capture phase so Theia's EditorNavigationContribution body
 * listener does not navigate a second, separate editor location history. The unified history itself
 * records editor file changes.
 */
function stopNavigationEvent(event: MouseEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
}
