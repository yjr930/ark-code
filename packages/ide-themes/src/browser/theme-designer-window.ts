import { BaseWidget, Widget } from '@theia/core/lib/browser/widgets/widget';
import { Disposable } from '@theia/core/lib/common/disposable';
import { PALETTE_ROLES, PaletteId, PaletteRole, kebabRole, palettes } from '@arkcode/palette';
import {
    BASE_PALETTE_IDS,
    CustomPalette,
    CustomPaletteService,
    normalizeHexColor,
} from './custom-palette';
import { PALETTE_ROLE_GROUPS, PALETTE_ROLE_INFO } from './palette-role-info';

/** Class of the floating Theme Designer window. */
export const THEME_DESIGNER_WINDOW_CLASS = 'arkcode-theme-designer-window';

/** Local storage key of the window bounds. */
const BOUNDS_STORAGE_KEY = 'arkcode.themeDesigner.bounds';

interface RoleRow {
    readonly role: PaletteRole;
    readonly root: HTMLElement;
    readonly colorInput: HTMLInputElement;
    readonly hexInput: HTMLInputElement;
    readonly resetButton: HTMLButtonElement;
}

interface WindowBounds {
    left: number;
    top: number;
    width: number;
    height: number;
}

/**
 * Floating window of `Ark > Theme Designer...`.
 *
 * The window is modeless and does not cover the workbench with an overlay, so the IDE stays usable
 * while colors change. Its header drags the window, the bottom-right corner resizes it, and the
 * palette bar manages the custom palettes: every palette has its own name, base palette and colors,
 * can be added, selected and deleted, and registers its own workbench theme.
 */
export class ArkThemeDesignerWindow extends BaseWidget {
    protected draft: CustomPalette | undefined;
    protected readonly baseButtons = new Map<PaletteId, HTMLButtonElement>();
    protected readonly rows = new Map<PaletteRole, RoleRow>();
    protected paletteSelect!: HTMLSelectElement;
    protected nameInput!: HTMLInputElement;
    protected deleteButton!: HTMLButtonElement;
    protected editorContent!: HTMLElement;
    protected emptyState!: HTMLElement;
    protected boundsListenerAdded = false;

    constructor(protected readonly service: CustomPaletteService) {
        super();
        this.id = 'arkcode-theme-designer-window';
        this.addClass(THEME_DESIGNER_WINDOW_CLASS);
        this.node.tabIndex = -1;
        this.draft = service.prepare();
        this.build();
        this.syncAll();
    }

    /** Attaches the floating window, restores its bounds and focuses it. */
    open(): void {
        if (!this.isAttached) {
            Widget.attach(this, document.body);
        }
        this.restoreBounds();
        if (!this.boundsListenerAdded) {
            this.boundsListenerAdded = true;
            const listener = () => this.clampIntoViewport();
            window.addEventListener('resize', listener);
            this.toDispose.push(Disposable.create(() => window.removeEventListener('resize', listener)));
        }
        this.node.focus({ preventScroll: true });
    }

    /** Closes the window, saving pending palette and bounds changes. */
    close(): void {
        this.commitName();
        this.saveBounds();
        void this.service.flush();
        if (this.isAttached) {
            Widget.detach(this);
        }
        this.dispose();
    }

    /** Brings an already open window back into view. */
    reveal(): void {
        this.clampIntoViewport();
        this.node.focus({ preventScroll: true });
    }

    protected build(): void {
        const header = this.createElement('div', 'theme-designer-window-header');
        const title = this.createElement('div', 'theme-designer-window-title');
        const name = document.createElement('strong');
        name.textContent = 'Theme Designer';
        const hint = document.createElement('span');
        hint.textContent = 'Live preview · drag header to move · resize from the corner';
        title.append(name, hint);

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.classList.add('theme-designer-window-close');
        closeButton.textContent = '×';
        closeButton.title = 'Close Theme Designer';
        closeButton.setAttribute('aria-label', 'Close Theme Designer');
        closeButton.addEventListener('click', () => this.close());
        header.append(title, closeButton);
        header.addEventListener('pointerdown', event => this.beginDrag(event));
        this.node.appendChild(header);

        const body = this.createElement('div', 'theme-designer-window-body');
        body.appendChild(this.createPaletteBar());

        this.emptyState = this.createElement('div', 'theme-designer-empty');
        const emptyText = document.createElement('p');
        emptyText.textContent = 'No custom palettes yet. Create one from the current theme palette to start designing.';
        const emptyButton = document.createElement('button');
        emptyButton.type = 'button';
        emptyButton.classList.add('theme-designer-primary-button');
        emptyButton.textContent = 'New palette';
        emptyButton.addEventListener('click', () => this.createPalette());
        this.emptyState.append(emptyText, emptyButton);
        body.appendChild(this.emptyState);

        this.editorContent = this.createElement('div', 'theme-designer-editor');
        this.editorContent.append(this.createBasePaletteSection(), this.createRoleSection());
        body.appendChild(this.editorContent);

        const note = this.createElement('div', 'theme-designer-note');
        note.textContent = 'Changes apply live to the whole window and the Agents app. '
            + 'Every palette appears in Preferences: Color Theme under its name; '
            + 'palettes are saved automatically in the user setting arkcode.theme.customPalettes.';
        body.appendChild(note);
        this.node.appendChild(body);
    }

    protected createPaletteBar(): HTMLElement {
        const bar = this.createElement('div', 'theme-designer-palette-bar');

        const selectField = this.createElement('label', 'theme-designer-field');
        const selectLabel = document.createElement('span');
        selectLabel.textContent = 'Theme palette';
        this.paletteSelect = document.createElement('select');
        this.paletteSelect.classList.add('theme-designer-palette-select');
        this.paletteSelect.addEventListener('change', () => this.selectPalette(this.paletteSelect.value));
        selectField.append(selectLabel, this.paletteSelect);

        const nameField = this.createElement('label', 'theme-designer-field');
        const nameLabel = document.createElement('span');
        nameLabel.textContent = 'Name';
        this.nameInput = document.createElement('input');
        this.nameInput.type = 'text';
        this.nameInput.classList.add('theme-designer-name');
        this.nameInput.spellcheck = false;
        this.nameInput.addEventListener('input', () => this.onNameInput());
        this.nameInput.addEventListener('change', () => this.commitName());
        this.nameInput.addEventListener('blur', () => this.commitName());
        this.nameInput.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                this.commitName();
                this.nameInput.blur();
            }
        });
        nameField.append(nameLabel, this.nameInput);

        const actions = this.createElement('div', 'theme-designer-palette-actions');
        const newButton = document.createElement('button');
        newButton.type = 'button';
        newButton.classList.add('theme-designer-secondary-button');
        newButton.textContent = 'New palette';
        newButton.title = 'Create a new custom palette from the selected base palette';
        newButton.addEventListener('click', () => this.createPalette());
        this.deleteButton = document.createElement('button');
        this.deleteButton.type = 'button';
        this.deleteButton.classList.add('theme-designer-secondary-button', 'danger');
        this.deleteButton.textContent = 'Delete';
        this.deleteButton.title = 'Delete the selected custom palette';
        this.deleteButton.addEventListener('click', () => this.deletePalette());
        const saveHint = this.createElement('span', 'theme-designer-save-hint');
        saveHint.textContent = 'Changes apply live and save automatically';
        actions.append(newButton, this.deleteButton, saveHint);

        const firstRow = this.createElement('div', 'theme-designer-palette-row');
        firstRow.append(selectField, actions);
        const secondRow = this.createElement('div', 'theme-designer-palette-row');
        secondRow.appendChild(nameField);
        bar.append(firstRow, secondRow);
        return bar;
    }

    protected createBasePaletteSection(): HTMLElement {
        const section = this.createElement('section', 'theme-designer-section');
        const heading = this.createElement('h3', 'theme-designer-section-title');
        heading.textContent = '1. Base palette';
        section.appendChild(heading);
        const grid = this.createElement('div', 'theme-designer-base-grid');
        for (const id of BASE_PALETTE_IDS) {
            const palette = palettes[id];
            const button = document.createElement('button');
            button.type = 'button';
            button.classList.add('theme-designer-base');
            button.title = `${palette.label} — ${palette.description}`;
            button.addEventListener('click', () => this.selectBase(id));

            const swatches = this.createElement('span', 'theme-designer-base-swatches');
            for (const color of [palette.colors.bg, palette.colors.surface2, palette.colors.accent]) {
                const swatch = document.createElement('i');
                swatch.style.background = color;
                swatches.appendChild(swatch);
            }
            const copy = this.createElement('span', 'theme-designer-base-copy');
            const name = document.createElement('strong');
            name.textContent = palette.label;
            const meta = document.createElement('small');
            meta.textContent = palette.group === 'light' ? 'Light' : 'Dark';
            copy.append(name, meta);

            button.append(swatches, copy);
            grid.appendChild(button);
            this.baseButtons.set(id, button);
        }
        section.appendChild(grid);
        return section;
    }

    protected createRoleSection(): HTMLElement {
        const section = this.createElement('section', 'theme-designer-section');
        const heading = this.createElement('h3', 'theme-designer-section-title');
        heading.textContent = '2. UI element colors';
        section.appendChild(heading);
        for (const group of PALETTE_ROLE_GROUPS) {
            const groupSection = this.createElement('div', 'theme-designer-group');
            const groupTitle = this.createElement('h4', 'theme-designer-group-title');
            groupTitle.textContent = group.label;
            groupSection.appendChild(groupTitle);
            const grid = this.createElement('div', 'theme-designer-role-grid');
            for (const role of group.roles) {
                grid.appendChild(this.createRoleRow(role));
            }
            groupSection.appendChild(grid);
            section.appendChild(groupSection);
        }
        return section;
    }

    protected createRoleRow(role: PaletteRole): HTMLElement {
        const info = PALETTE_ROLE_INFO[role];
        const root = this.createElement('div', 'theme-designer-role');

        const head = this.createElement('div', 'theme-designer-role-head');
        const colorInput = document.createElement('input');
        colorInput.type = 'color';
        colorInput.classList.add('theme-designer-color');
        colorInput.setAttribute('aria-label', `${info.label} color`);
        colorInput.addEventListener('input', () => this.setRoleColor(role, colorInput.value, 'picker'));

        const title = this.createElement('div', 'theme-designer-role-title');
        const label = document.createElement('strong');
        label.textContent = info.label;
        const variable = document.createElement('code');
        variable.textContent = `--arkcode-agents-${kebabRole(role)}`;
        title.append(label, variable);

        const controls = this.createElement('div', 'theme-designer-role-controls');
        const hexInput = document.createElement('input');
        hexInput.type = 'text';
        hexInput.maxLength = 7;
        hexInput.spellcheck = false;
        hexInput.classList.add('theme-designer-hex');
        hexInput.setAttribute('aria-label', `${info.label} hex color`);
        hexInput.addEventListener('input', () => {
            const hex = normalizeHexColor(hexInput.value);
            hexInput.classList.toggle('invalid', !hex);
            if (hex) {
                this.setRoleColor(role, hex, 'hex');
            }
        });
        hexInput.addEventListener('blur', () => this.syncRow(role, true));
        hexInput.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                hexInput.blur();
            }
        });

        const resetButton = document.createElement('button');
        resetButton.type = 'button';
        resetButton.classList.add('theme-designer-reset');
        resetButton.textContent = 'Reset';
        resetButton.title = 'Reset this element to the base palette color';
        resetButton.addEventListener('click', () => this.resetRole(role));

        controls.append(hexInput, resetButton);
        head.append(colorInput, title, controls);

        const description = this.createElement('p', 'theme-designer-role-description');
        description.textContent = info.description;

        root.append(head, description);
        this.rows.set(role, { role, root, colorInput, hexInput, resetButton });
        return root;
    }

    /** Rebuilds the palette selector and writes the selected palette into every control. */
    protected syncAll(): void {
        this.refreshPaletteOptions();
        const hasDraft = !!this.draft;
        this.editorContent.hidden = !hasDraft;
        this.emptyState.hidden = hasDraft;
        this.nameInput.disabled = !hasDraft;
        this.deleteButton.disabled = !hasDraft;
        const draft = this.draft;
        if (!draft) {
            this.nameInput.value = '';
            return;
        }
        this.nameInput.value = draft.name;
        for (const [baseId, button] of this.baseButtons) {
            button.classList.toggle('selected', baseId === draft.base);
        }
        for (const role of PALETTE_ROLES) {
            this.syncRow(role, true);
        }
    }

    protected refreshPaletteOptions(): void {
        this.paletteSelect.replaceChildren();
        const list = this.service.allPalettes;
        if (list.length === 0) {
            const option = document.createElement('option');
            option.value = '';
            option.textContent = 'No palettes';
            this.paletteSelect.appendChild(option);
            this.paletteSelect.disabled = true;
            return;
        }
        this.paletteSelect.disabled = false;
        for (const palette of list) {
            const option = document.createElement('option');
            option.value = palette.id;
            option.textContent = palette.name;
            this.paletteSelect.appendChild(option);
        }
        if (this.draft) {
            this.paletteSelect.value = this.draft.id;
        }
    }

    protected updateOptionLabel(id: string, name: string): void {
        for (const option of Array.from(this.paletteSelect.options)) {
            if (option.value === id) {
                option.textContent = name;
            }
        }
    }

    protected selectPalette(id: string): void {
        const selected = this.service.selectPalette(id);
        if (!selected) {
            return;
        }
        this.draft = selected;
        this.syncAll();
    }

    protected createPalette(): void {
        const base = this.draft?.base;
        this.draft = this.service.createPalette(base);
        this.syncAll();
    }

    protected deletePalette(): void {
        if (!this.draft) {
            return;
        }
        this.draft = this.service.deletePalette(this.draft.id);
        this.syncAll();
    }

    protected onNameInput(): void {
        if (!this.draft) {
            return;
        }
        this.draft = { ...this.draft, name: this.nameInput.value };
        this.updateOptionLabel(this.draft.id, this.nameInput.value.trim() || 'Custom');
    }

    protected commitName(): void {
        if (!this.draft) {
            return;
        }
        const trimmed = this.nameInput.value.trim();
        const stored = this.service.allPalettes.find(palette => palette.id === this.draft!.id);
        const unchanged = !!trimmed && !!stored && stored.name === trimmed && stored.base === this.draft.base
            && PALETTE_ROLES.every(role => stored.colors[role] === this.draft!.colors[role]);
        if (unchanged) {
            this.draft = { ...this.draft, name: trimmed };
        } else {
            this.draft = this.service.savePalette({ ...this.draft, name: trimmed }, false);
        }
        this.nameInput.value = this.draft.name;
        this.updateOptionLabel(this.draft.id, this.draft.name);
    }

    protected selectBase(id: PaletteId): void {
        if (!this.draft) {
            return;
        }
        this.draft = { ...this.draft, base: id, colors: { ...palettes[id].colors } };
        for (const [baseId, button] of this.baseButtons) {
            button.classList.toggle('selected', baseId === id);
        }
        for (const role of PALETTE_ROLES) {
            this.syncRow(role, true);
        }
        this.draft = this.service.savePalette(this.draft, true);
    }

    protected setRoleColor(role: PaletteRole, value: string, source: 'picker' | 'hex' | 'reset'): void {
        if (!this.draft) {
            return;
        }
        const hex = normalizeHexColor(value);
        if (!hex) {
            return;
        }
        if (this.draft.colors[role] !== hex) {
            this.draft = {
                ...this.draft,
                colors: { ...this.draft.colors, [role]: hex },
            };
            this.draft = this.service.savePalette(this.draft, true);
        }
        const row = this.rows.get(role);
        if (!row) {
            return;
        }
        if (source !== 'picker') {
            row.colorInput.value = hex;
        }
        if (source !== 'hex') {
            row.hexInput.value = hex;
            row.hexInput.classList.remove('invalid');
        }
        this.updateRowState(row);
    }

    protected resetRole(role: PaletteRole): void {
        if (!this.draft) {
            return;
        }
        this.setRoleColor(role, palettes[this.draft.base].colors[role], 'reset');
        this.syncRow(role, true);
    }

    /** Writes the current color into the controls of a row, optionally including the hex field. */
    protected syncRow(role: PaletteRole, overwriteText: boolean): void {
        const row = this.rows.get(role);
        if (!row || !this.draft) {
            return;
        }
        const color = this.draft.colors[role];
        row.colorInput.value = color;
        if (overwriteText) {
            row.hexInput.value = color;
            row.hexInput.classList.remove('invalid');
        }
        this.updateRowState(row);
    }

    protected updateRowState(row: RoleRow): void {
        if (!this.draft) {
            return;
        }
        const color = this.draft.colors[row.role];
        const baseColor = palettes[this.draft.base].colors[row.role];
        row.resetButton.disabled = color === baseColor;
        row.root.classList.toggle('modified', color !== baseColor);
    }

    protected beginDrag(event: PointerEvent): void {
        if (event.button !== 0) {
            return;
        }
        const target = event.target;
        if (target instanceof Element && target.closest('button')) {
            return;
        }
        const rect = this.node.getBoundingClientRect();
        const startX = event.clientX;
        const startY = event.clientY;
        const startLeft = rect.left;
        const startTop = rect.top;
        this.node.classList.add('dragging');
        const move = (moveEvent: PointerEvent) => {
            const width = this.node.offsetWidth;
            const height = this.node.offsetHeight;
            const left = clamp(startLeft + moveEvent.clientX - startX, 8, Math.max(8, window.innerWidth - width - 8));
            const top = clamp(startTop + moveEvent.clientY - startY, 32, Math.max(32, window.innerHeight - height - 8));
            this.node.style.left = `${left}px`;
            this.node.style.top = `${top}px`;
        };
        const up = () => {
            this.node.classList.remove('dragging');
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            this.saveBounds();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        event.preventDefault();
    }

    protected restoreBounds(): void {
        const saved = this.readBounds();
        const maxWidth = Math.max(320, window.innerWidth - 16);
        const maxHeight = Math.max(260, window.innerHeight - 16);
        const width = clamp(saved?.width ?? Math.min(720, window.innerWidth - 96), 460, maxWidth);
        const height = clamp(saved?.height ?? Math.min(760, window.innerHeight - 140), 320, maxHeight);
        const left = clamp(saved?.left ?? window.innerWidth - width - 24, 8, Math.max(8, window.innerWidth - width - 8));
        const top = clamp(saved?.top ?? 64, 32, Math.max(32, window.innerHeight - height - 8));
        this.applyBounds({ left, top, width, height });
    }

    protected clampIntoViewport(): void {
        if (!this.isAttached) {
            return;
        }
        const rect = this.node.getBoundingClientRect();
        const width = clamp(rect.width, 460, Math.max(320, window.innerWidth - 16));
        const height = clamp(rect.height, 320, Math.max(260, window.innerHeight - 16));
        const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
        const top = clamp(rect.top, 32, Math.max(32, window.innerHeight - height - 8));
        this.applyBounds({ left, top, width, height });
    }

    protected applyBounds(bounds: WindowBounds): void {
        this.node.style.width = `${bounds.width}px`;
        this.node.style.height = `${bounds.height}px`;
        this.node.style.left = `${bounds.left}px`;
        this.node.style.top = `${bounds.top}px`;
    }

    protected saveBounds(): void {
        try {
            const rect = this.node.getBoundingClientRect();
            const bounds: WindowBounds = {
                left: Math.round(rect.left),
                top: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
            };
            window.localStorage.setItem(BOUNDS_STORAGE_KEY, JSON.stringify(bounds));
        } catch {
            // Local storage can be unavailable in restricted profiles; the window still works.
        }
    }

    protected readBounds(): WindowBounds | undefined {
        try {
            const raw = window.localStorage.getItem(BOUNDS_STORAGE_KEY);
            if (!raw) {
                return undefined;
            }
            const value = JSON.parse(raw) as Partial<WindowBounds>;
            if (
                typeof value.left !== 'number' || typeof value.top !== 'number'
                || typeof value.width !== 'number' || typeof value.height !== 'number'
                || !Number.isFinite(value.left) || !Number.isFinite(value.top)
                || !Number.isFinite(value.width) || !Number.isFinite(value.height)
            ) {
                return undefined;
            }
            return value as WindowBounds;
        } catch {
            return undefined;
        }
    }

    protected createElement<K extends keyof HTMLElementTagNameMap>(
        tag: K,
        className: string
    ): HTMLElementTagNameMap[K] {
        const element = document.createElement(tag);
        element.classList.add(className);
        return element;
    }
}

function clamp(value: number, minimum: number, maximum: number): number {
    return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}
