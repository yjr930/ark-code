import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { inject, injectable } from '@theia/core/shared/inversify';
import { activeComposerEditingTarget } from '../ui/conversation/composer-editing';
import { IS_MAC_CLIENT } from '../ui/keyboard';

/** Editors that own their text editing shortcuts and context menus. */
export const EXCLUDED_SELECTOR = '.monaco-editor, .cm-editor, .xterm';

/** Input types that accept free-form text. */
export const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'password', 'email']);

/** Returns whether the element is an editable text input, textarea or contenteditable container. */
export function isTextEditingElement(element: Element | null): element is HTMLElement {
    if (!element) {
        return false;
    }
    if (element.closest(EXCLUDED_SELECTOR)) {
        return false;
    }
    if (element instanceof HTMLTextAreaElement) {
        return !element.disabled && !element.readOnly;
    }
    if (element instanceof HTMLInputElement) {
        const type = (element.type || 'text').toLowerCase();
        return !element.disabled && !element.readOnly && TEXT_INPUT_TYPES.has(type);
    }
    return element instanceof HTMLElement && element.isContentEditable === true;
}

/** Returns the focused element when it is an editable text target. */
export function activeTextEditingElement(): HTMLElement | undefined {
    const active = document.activeElement;
    return isTextEditingElement(active) ? active : undefined;
}

/**
 * Resolves the editable target of a context menu event.
 *
 * A contenteditable target climbs to its highest editable ancestor, because inner spans of the
 * composer are editable too and the whole composer root owns the draft text.
 */
function contextTextEditingElement(eventTarget: EventTarget | null): HTMLElement | undefined {
    const target = eventTarget instanceof Element
        ? eventTarget
        : eventTarget instanceof Node
            ? eventTarget.parentElement
            : null;
    if (!target || target.closest(EXCLUDED_SELECTOR)) {
        return undefined;
    }
    let current: Element | null = target;
    while (current) {
        if (current instanceof HTMLInputElement || current instanceof HTMLTextAreaElement) {
            return isTextEditingElement(current) ? current : undefined;
        }
        if (current instanceof HTMLElement && current.isContentEditable) {
            let root: HTMLElement = current;
            let parent = root.parentElement;
            while (parent instanceof HTMLElement && parent.isContentEditable) {
                root = parent;
                parent = root.parentElement;
            }
            return isTextEditingElement(root) ? root : undefined;
        }
        current = current.parentElement;
    }
    return undefined;
}

/** Returns the selected text of the target, or an empty string when the selection is empty. */
function selectionText(target: HTMLElement): string {
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const start = target.selectionStart;
        const end = target.selectionEnd;
        if (start === null || end === null || end <= start) {
            return '';
        }
        return target.value.slice(start, end);
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return '';
    }
    const range = selection.getRangeAt(0);
    if (!target.contains(range.commonAncestorContainer)) {
        return '';
    }
    return selection.toString();
}

type TextAction = (target: HTMLElement) => void | Promise<void>;

interface MenuItemDefinition {
    label: string;
    shortcut: string;
    action: TextAction;
    disabled?: boolean;
}

const MENU_CLASS = 'arkcode-text-edit-menu';
const MENU_ITEM_CLASS = 'arkcode-text-edit-menu-item';
const MENU_SHORTCUT_CLASS = 'arkcode-text-edit-menu-shortcut';
const MENU_SEPARATOR_CLASS = 'arkcode-text-edit-menu-separator';

/**
 * Adds desktop text editing shortcuts and a right-click editing menu to text inputs, textareas
 * and contenteditable elements outside Monaco, CodeMirror and xterm.
 *
 * The keydown listener runs in the capture phase on `document` and is installed while frontend
 * contributions start, which is earlier than Theia's keybinding listener. The contribution also
 * registers handlers for the core editing commands so the Edit menu and the command palette act on
 * the focused text target.
 */
@injectable()
export class AgentsTextEditingContribution implements FrontendApplicationContribution, CommandContribution {
    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;

    protected menu: HTMLElement | undefined;
    protected menuButtons: HTMLButtonElement[] = [];
    protected menuActiveIndex = -1;

    registerCommands(commands: CommandRegistry): void {
        const handlers: Array<[string, TextAction]> = [
            [CommonCommands.UNDO.id, target => this.undo(target)],
            [CommonCommands.REDO.id, target => this.redo(target)],
            [CommonCommands.CUT.id, target => this.cut(target)],
            [CommonCommands.COPY.id, target => this.copy(target)],
            [CommonCommands.PASTE.id, target => this.paste(target)],
            [CommonCommands.SELECT_ALL.id, target => this.selectAll(target)]
        ];
        for (const [id, action] of handlers) {
            commands.registerHandler(id, {
                isEnabled: () => activeTextEditingElement() !== undefined,
                execute: () => {
                    const target = activeTextEditingElement();
                    if (!target) {
                        return;
                    }
                    return action(target);
                }
            });
        }
    }

    onStart(): void {
        document.addEventListener('keydown', this.handleKeyDown, true);
        document.addEventListener('contextmenu', this.handleContextMenu, true);
    }

    onStop(): void {
        document.removeEventListener('keydown', this.handleKeyDown, true);
        document.removeEventListener('contextmenu', this.handleContextMenu, true);
        this.closeMenu();
    }

    protected readonly handleKeyDown = (event: KeyboardEvent): void => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
            return;
        }
        const target = activeTextEditingElement();
        if (!target) {
            return;
        }
        const mod = IS_MAC_CLIENT ? event.metaKey : event.ctrlKey;
        if (!mod || event.altKey) {
            return;
        }
        const key = event.key.toLowerCase();
        let action: TextAction | undefined;
        if (key === 'z') {
            action = event.shiftKey ? t => this.redo(t) : t => this.undo(t);
        } else if (key === 'y' && !IS_MAC_CLIENT && !event.shiftKey) {
            action = t => this.redo(t);
        } else if (!event.shiftKey) {
            switch (key) {
                case 'x':
                    action = t => this.cut(t);
                    break;
                case 'c':
                    action = t => this.copy(t);
                    break;
                case 'v':
                    action = t => this.paste(t);
                    break;
                case 'a':
                    action = t => this.selectAll(t);
                    break;
            }
        }
        if (!action) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        this.closeMenu();
        void action(target);
    };

    protected readonly handleContextMenu = (event: MouseEvent): void => {
        const target = contextTextEditingElement(event.target);
        if (!target) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.showMenu(target, event.clientX, event.clientY);
    };

    protected undo(target: HTMLElement): void {
        target.focus();
        const composer = activeComposerEditingTarget();
        if (composer && composer.element === target) {
            composer.undo();
            return;
        }
        document.execCommand('undo');
    }

    protected redo(target: HTMLElement): void {
        target.focus();
        const composer = activeComposerEditingTarget();
        if (composer && composer.element === target) {
            composer.redo();
            return;
        }
        document.execCommand('redo');
    }

    protected selectAll(target: HTMLElement): void {
        target.focus();
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
            target.select();
            return;
        }
        const range = document.createRange();
        range.selectNodeContents(target);
        const selection = window.getSelection();
        if (!selection) {
            return;
        }
        selection.removeAllRanges();
        selection.addRange(range);
    }

    protected async copy(target: HTMLElement): Promise<void> {
        target.focus();
        const text = selectionText(target);
        if (text) {
            await this.clipboardService.writeText(text);
        }
    }

    protected async cut(target: HTMLElement): Promise<void> {
        target.focus();
        const text = selectionText(target);
        if (!text) {
            return;
        }
        await this.clipboardService.writeText(text);
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
            document.execCommand('insertText', false, '');
            return;
        }
        if (document.execCommand('delete')) {
            return;
        }
        const selection = window.getSelection();
        selection?.deleteFromDocument();
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }

    protected async paste(target: HTMLElement): Promise<void> {
        target.focus();
        try {
            if (document.execCommand('paste')) {
                return;
            }
        } catch {
            // The native paste command is disabled in this context; the clipboard text fallback runs below.
        }
        const text = await this.clipboardService.readText();
        if (text) {
            document.execCommand('insertText', false, text);
        }
    }

    protected showMenu(target: HTMLElement, clientX: number, clientY: number): void {
        this.closeMenu();

        const menu = document.createElement('div');
        menu.className = MENU_CLASS;
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', 'Text editing actions');
        menu.addEventListener('mousedown', event => event.preventDefault());
        menu.addEventListener('contextmenu', event => event.preventDefault());

        const hasSelection = selectionText(target) !== '';
        const mac = IS_MAC_CLIENT;
        const definitions: Array<MenuItemDefinition | 'separator'> = [
            { label: 'Undo', shortcut: mac ? '⌘Z' : 'Ctrl+Z', action: t => this.undo(t) },
            { label: 'Redo', shortcut: mac ? '⇧⌘Z' : 'Ctrl+Y', action: t => this.redo(t) },
            'separator',
            { label: 'Cut', shortcut: mac ? '⌘X' : 'Ctrl+X', action: t => this.cut(t), disabled: !hasSelection },
            { label: 'Copy', shortcut: mac ? '⌘C' : 'Ctrl+C', action: t => this.copy(t), disabled: !hasSelection },
            { label: 'Paste', shortcut: mac ? '⌘V' : 'Ctrl+V', action: t => this.paste(t) },
            'separator',
            { label: 'Select All', shortcut: mac ? '⌘A' : 'Ctrl+A', action: t => this.selectAll(t) }
        ];

        const buttons: HTMLButtonElement[] = [];
        for (const definition of definitions) {
            if (definition === 'separator') {
                const separator = document.createElement('div');
                separator.className = MENU_SEPARATOR_CLASS;
                separator.setAttribute('role', 'separator');
                menu.append(separator);
                continue;
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.className = MENU_ITEM_CLASS;
            button.setAttribute('role', 'menuitem');
            button.tabIndex = -1;
            button.disabled = definition.disabled === true;
            const label = document.createElement('span');
            label.textContent = definition.label;
            const shortcut = document.createElement('span');
            shortcut.className = MENU_SHORTCUT_CLASS;
            shortcut.textContent = definition.shortcut;
            button.append(label, shortcut);
            button.addEventListener('click', () => {
                if (button.disabled) {
                    return;
                }
                this.closeMenu();
                void definition.action(target);
            });
            menu.append(button);
            if (!button.disabled) {
                buttons.push(button);
            }
        }

        menu.style.visibility = 'hidden';
        menu.style.left = '0px';
        menu.style.top = '0px';
        document.body.append(menu);

        const rect = menu.getBoundingClientRect();
        const margin = 8;
        const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
        const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
        menu.style.left = `${Math.min(Math.max(clientX, margin), maxLeft)}px`;
        menu.style.top = `${Math.min(Math.max(clientY, margin), maxTop)}px`;
        menu.style.visibility = 'visible';

        this.menu = menu;
        this.menuButtons = buttons;
        this.menuActiveIndex = -1;

        document.addEventListener('keydown', this.handleMenuKeyDown, true);
        document.addEventListener('mousedown', this.handleMenuOutsideMouseDown, true);
        window.addEventListener('scroll', this.handleMenuDismiss, true);
        window.addEventListener('resize', this.handleMenuDismiss);
        window.addEventListener('blur', this.handleMenuDismiss);
    }

    protected closeMenu(): void {
        if (!this.menu) {
            return;
        }
        document.removeEventListener('keydown', this.handleMenuKeyDown, true);
        document.removeEventListener('mousedown', this.handleMenuOutsideMouseDown, true);
        window.removeEventListener('scroll', this.handleMenuDismiss, true);
        window.removeEventListener('resize', this.handleMenuDismiss);
        window.removeEventListener('blur', this.handleMenuDismiss);
        this.menu.remove();
        this.menu = undefined;
        this.menuButtons = [];
        this.menuActiveIndex = -1;
    }

    protected readonly handleMenuKeyDown = (event: KeyboardEvent): void => {
        if (!this.menu) {
            return;
        }
        if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            this.closeMenu();
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            this.moveMenuActive(event.key);
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            const button = this.menuButtons[this.menuActiveIndex];
            if (button) {
                event.preventDefault();
                event.stopPropagation();
                button.click();
            }
        }
    };

    protected moveMenuActive(key: string): void {
        const buttons = this.menuButtons;
        if (buttons.length === 0) {
            return;
        }
        let index = this.menuActiveIndex;
        if (key === 'ArrowDown') {
            index = index < 0 ? 0 : (index + 1) % buttons.length;
        } else if (key === 'ArrowUp') {
            index = index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length;
        } else if (key === 'Home') {
            index = 0;
        } else {
            index = buttons.length - 1;
        }
        for (const button of buttons) {
            button.classList.remove('active');
        }
        buttons[index].classList.add('active');
        this.menuActiveIndex = index;
    }

    protected readonly handleMenuOutsideMouseDown = (event: MouseEvent): void => {
        if (this.menu && event.target instanceof Node && this.menu.contains(event.target)) {
            return;
        }
        this.closeMenu();
    };

    protected readonly handleMenuDismiss = (): void => {
        this.closeMenu();
    };
}
