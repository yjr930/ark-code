import { Message } from '@theia/core/lib/browser/widgets/widget';
import { AbstractDialog, Dialog, DialogProps } from '@theia/core/lib/browser/dialogs';
import { createRoot } from '@theia/core/shared/react-dom/client';
import { ArkAboutTabContribution } from './ark-about-tab';
import type {
    IdeCandidate,
    IdeUpdateCheckResult,
    IdeUpdateJob,
    IdeUpdateService,
    IdeUpdateState
} from '../common/ide-update-api';

/** Content class of the about dialog. */
export const ARK_ABOUT_DIALOG_CLASS = 'arkcode-about-dialog';

export interface ArkAboutDialogProps extends DialogProps {
    /** Product name that the backend reports for the running application. */
    readonly applicationName: string;
    /** Version that the backend reports for the running application. */
    readonly version: string;
    /** Opens the repository page of the project in the external browser. */
    readonly openRepository: () => void;
    /** IDE update, rollback and restart operations. */
    readonly ideUpdateService: IdeUpdateService;
    /** Tabs that other packages add next to the built-in Ark Code tab. */
    readonly tabs?: readonly ArkAboutTabContribution[];
}

const POLL_INTERVAL_MS = 1_000;
const MEGABYTE = 1024 * 1024;
const STEPS = [
    { id: 'resolving', label: 'Check for updates', phases: ['resolving'] },
    { id: 'downloading', label: 'Download', phases: ['downloading'] },
    { id: 'verifying', label: 'Verify', phases: ['verifying', 'validating'] },
    { id: 'staging', label: 'Install', phases: ['staging'] },
    { id: 'switching', label: 'Restart', phases: ['switching', 'health-check'] }
] as const;
const PHASE_ORDER = ['resolving', 'downloading', 'verifying', 'staging', 'validating', 'switching', 'health-check', 'committed', 'ready'];
const PHASE_LABELS: Record<string, string> = {
    resolving: 'Checking release',
    downloading: 'Downloading',
    verifying: 'Verifying',
    staging: 'Installing files',
    validating: 'Validating files',
    switching: 'Restarting',
    'health-check': 'Checking startup',
    ready: 'Waiting for restart',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Cancelled',
    'rolled-back': 'Rolled back'
};

type StepState = 'pending' | 'active' | 'done' | 'failed';
type BusyAction = 'check' | 'update' | 'rollback' | 'cancel' | 'restart';
type PendingConfirm = 'restart' | 'rollback';

const STEP_STATE_LABELS: Record<StepState, string> = {
    pending: 'Pending',
    active: 'Running',
    done: 'Done',
    failed: 'Failed'
};

interface StepEntry {
    phase?: string;
    startedAt?: string;
    finishedAt?: string;
    message?: string;
}

interface StepRow {
    id: string;
    label: string;
    state: StepState;
    message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStepEntries(steps: unknown): StepEntry[] {
    if (!Array.isArray(steps)) {
        return [];
    }
    const entries: StepEntry[] = [];
    for (const item of steps) {
        if (!isRecord(item)) {
            continue;
        }
        entries.push({
            phase: typeof item.phase === 'string' ? item.phase : undefined,
            startedAt: typeof item.startedAt === 'string' ? item.startedAt : undefined,
            finishedAt: typeof item.finishedAt === 'string' ? item.finishedAt : undefined,
            message: typeof item.message === 'string' ? item.message : undefined
        });
    }
    return entries;
}

function stepState(job: IdeUpdateJob, phases: readonly string[], entries: StepEntry[]): StepState {
    const failedJob = job.status === 'failed' || job.status === 'rolled-back';
    const phase = job.phase ?? '';
    const failingRow = phases.includes(phase);
    if (entries.length > 0) {
        if (failedJob && failingRow && entries.some(entry => !entry.finishedAt)) {
            return 'failed';
        }
        return entries.every(entry => entry.finishedAt) ? 'done' : 'active';
    }
    const phaseIndex = PHASE_ORDER.indexOf(phase);
    const firstIndex = PHASE_ORDER.indexOf(phases[0]);
    const lastIndex = PHASE_ORDER.indexOf(phases[phases.length - 1]);
    if (phaseIndex < 0 || firstIndex < 0 || lastIndex < 0) {
        return 'pending';
    }
    if (failedJob && failingRow) {
        return 'failed';
    }
    if (phaseIndex > lastIndex) {
        return 'done';
    }
    if (phaseIndex < firstIndex) {
        return 'pending';
    }
    if (job.status === 'succeeded' || job.status === 'done' || job.status === 'ready') {
        return 'done';
    }
    return job.status === 'cancelled' ? 'pending' : 'active';
}

function buildSteps(job: IdeUpdateJob): StepRow[] {
    const entries = readStepEntries(job.steps);
    return STEPS.map(definition => {
        const matching = entries.filter(entry => entry.phase && (definition.phases as readonly string[]).includes(entry.phase));
        const messages = matching.map(entry => entry.message).filter((message): message is string => Boolean(message));
        return {
            id: definition.id,
            label: definition.label,
            state: stepState(job, definition.phases, matching),
            message: messages.length > 0 ? messages.join(' · ') : undefined
        };
    });
}

function formatMegabytes(bytes: number): string {
    return `${(bytes / MEGABYTE).toFixed(1)} MB`;
}

function formatPhase(phase: string): string {
    return PHASE_LABELS[phase] ?? phase;
}

function formatDuration(milliseconds: number): string {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (totalSeconds < 60) {
        return `${totalSeconds}s`;
    }
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
}

function isActiveJob(job: IdeUpdateJob): boolean {
    return job.status === 'running' || job.status === 'queued' || job.status === 'pending';
}

function isBlockingJob(job: IdeUpdateJob | null): boolean {
    return Boolean(job && (isActiveJob(job) || job.status === 'ready'));
}

/**
 * Modal dialog of the `About Ark Code` entry of the global menu.
 *
 * The dialog shows the product identity, the running IDE version, the installed prefix and the IDE update and
 * rollback controls in its built-in Ark Code tab. Other packages add tabs through {@link ArkAboutTabContribution}.
 * It polls the backend state every second while open and stops the timer when the dialog closes.
 */
export class ArkAboutDialog extends AbstractDialog<void> {
    protected readonly openRepository: () => void;
    protected readonly service: IdeUpdateService;
    protected readonly fallbackVersion: string;
    protected readonly contributedTabs: readonly ArkAboutTabContribution[];
    protected readonly tabButtons = new Map<string, HTMLButtonElement>();
    protected readonly tabPanels = new Map<string, HTMLElement>();
    protected readonly contributedMounts = new Map<string, HTMLElement>();
    protected readonly contributedRoots = new Map<string, { unmount(): void }>();
    protected readonly mountedContributedTabs = new Set<string>();
    protected activeTabId = 'ide';

    protected state: IdeUpdateState | undefined;
    protected job: IdeUpdateJob | null = null;
    protected checkResult: IdeUpdateCheckResult | undefined;
    protected errorMessage: string | null = null;
    protected busyAction: BusyAction | null = null;
    protected pendingConfirm: PendingConfirm | null = null;
    protected includePrerelease = true;
    protected restartRequested = false;
    protected dialogDisposed = false;
    protected refreshing = false;
    protected pollTimer: ReturnType<typeof setInterval> | undefined;
    protected renderedConfirmKey: string | null = null;

    protected versionNode!: HTMLElement;
    protected releaseNode!: HTMLElement;
    protected prefixRow!: HTMLElement;
    protected prefixNode!: HTMLElement;
    protected checkButton!: HTMLButtonElement;
    protected prereleaseCheckbox!: HTMLInputElement;
    protected candidateNode!: HTMLElement;
    protected updateButton!: HTMLButtonElement;
    protected rollbackButton!: HTMLButtonElement;
    protected restartButton!: HTMLButtonElement;
    protected cancelButton!: HTMLButtonElement;
    protected jobNode!: HTMLElement;
    protected confirmNode!: HTMLElement;
    protected errorNode!: HTMLElement;
    protected logNode!: HTMLElement;

    constructor(props: ArkAboutDialogProps) {
        super(props);
        this.openRepository = props.openRepository;
        this.service = props.ideUpdateService;
        this.fallbackVersion = props.version;
        this.contributedTabs = [...(props.tabs ?? [])].sort((left, right) => left.order - right.order);
        this.contentNode.classList.add(ARK_ABOUT_DIALOG_CLASS);
        this.contentNode.append(this.createTabbedShell(props));
        this.addCloseAction(this.appendCloseButton(Dialog.OK));
        this.activateTab(this.activeTabId);
        this.render();
    }

    get value(): void {
        return undefined;
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.startPolling();
    }

    protected override onAfterDetach(msg: Message): void {
        this.stopPolling();
        super.onAfterDetach(msg);
    }

    override dispose(): void {
        this.dialogDisposed = true;
        this.stopPolling();
        this.unmountContributedTabs();
        super.dispose();
    }

    protected createTabbedShell(props: ArkAboutDialogProps): HTMLElement {
        const shell = document.createElement('div');
        shell.classList.add('arkcode-about-shell');
        const showTabBar = this.contributedTabs.length > 0;
        if (showTabBar) {
            shell.append(this.createTabBar());
        }
        const panels = document.createElement('div');
        panels.classList.add('arkcode-about-panels');
        panels.append(this.createIdePanel(props));
        for (const contribution of this.contributedTabs) {
            if (this.tabPanels.has(contribution.id)) {
                continue;
            }
            panels.append(this.createContributedPanel(contribution));
        }
        shell.append(panels);
        return shell;
    }

    protected createTabBar(): HTMLElement {
        const tabBar = document.createElement('div');
        tabBar.classList.add('arkcode-about-tabs');
        tabBar.setAttribute('role', 'tablist');
        tabBar.setAttribute('aria-label', 'About sections');
        const entries: ArkAboutTabContribution[] = [
            { id: 'ide', label: 'Ark Code', order: 0, render: () => undefined },
            ...this.contributedTabs
        ];
        for (const entry of entries) {
            if (this.tabButtons.has(entry.id)) {
                continue;
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.classList.add('arkcode-about-tab');
            button.id = `arkcode-about-tab-${entry.id}`;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', entry.id === this.activeTabId ? 'true' : 'false');
            button.setAttribute('aria-controls', `arkcode-about-panel-${entry.id}`);
            button.dataset.tabId = entry.id;
            button.tabIndex = entry.id === this.activeTabId ? 0 : -1;
            button.textContent = entry.label;
            button.addEventListener('click', () => this.activateTab(entry.id));
            button.addEventListener('keydown', event => this.handleTabKeydown(event, entry.id));
            this.tabButtons.set(entry.id, button);
            tabBar.append(button);
        }
        return tabBar;
    }

    protected createIdePanel(props: ArkAboutDialogProps): HTMLElement {
        const panel = this.createTabPanel('ide');
        const scroll = document.createElement('div');
        scroll.classList.add('arkcode-about-panel-scroll');
        scroll.append(this.createAboutSection(props), this.createUpdatesSection());
        panel.append(scroll);
        this.tabPanels.set('ide', panel);
        return panel;
    }

    protected createContributedPanel(contribution: ArkAboutTabContribution): HTMLElement {
        const panel = this.createTabPanel(contribution.id);
        const scroll = document.createElement('div');
        scroll.classList.add('arkcode-about-panel-scroll');
        const mount = document.createElement('div');
        mount.classList.add('arkcode-about-contributed-tab');
        mount.dataset.tabId = contribution.id;
        scroll.append(mount);
        panel.append(scroll);
        this.tabPanels.set(contribution.id, panel);
        this.contributedMounts.set(contribution.id, mount);
        return panel;
    }

    protected createTabPanel(id: string): HTMLElement {
        const panel = document.createElement('div');
        panel.classList.add('arkcode-about-tab-panel');
        panel.id = `arkcode-about-panel-${id}`;
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', `arkcode-about-tab-${id}`);
        panel.dataset.tabId = id;
        this.setVisible(panel, id === this.activeTabId);
        return panel;
    }

    protected handleTabKeydown(event: KeyboardEvent, id: string): void {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
            return;
        }
        const ids = Array.from(this.tabButtons.keys());
        const index = ids.indexOf(id);
        if (index < 0 || ids.length === 0) {
            return;
        }
        event.preventDefault();
        const offset = event.key === 'ArrowRight' ? 1 : -1;
        const nextId = ids[(index + offset + ids.length) % ids.length];
        this.activateTab(nextId);
        this.tabButtons.get(nextId)?.focus();
    }

    protected activateTab(id: string): void {
        if (!this.tabPanels.has(id)) {
            return;
        }
        this.activeTabId = id;
        for (const [tabId, button] of this.tabButtons) {
            const active = tabId === id;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.tabIndex = active ? 0 : -1;
        }
        for (const [tabId, panel] of this.tabPanels) {
            this.setVisible(panel, tabId === id);
        }
        this.mountContributedTab(id);
    }

    protected mountContributedTab(id: string): void {
        if (this.mountedContributedTabs.has(id)) {
            return;
        }
        const contribution = this.contributedTabs.find(tab => tab.id === id);
        const mount = this.contributedMounts.get(id);
        if (!contribution || !mount) {
            return;
        }
        this.mountedContributedTabs.add(id);
        try {
            const root = createRoot(mount);
            this.contributedRoots.set(id, root);
            root.render(contribution.render());
        } catch (error) {
            this.mountedContributedTabs.delete(id);
            mount.replaceChildren(this.createNote(`Unable to render the ${contribution.label} tab: ${this.describeError(error)}`));
        }
    }

    protected unmountContributedTabs(): void {
        this.mountedContributedTabs.clear();
        for (const root of this.contributedRoots.values()) {
            try {
                root.unmount();
            } catch {
                // A root that is already unmounted has nothing left to clean up.
            }
        }
        this.contributedRoots.clear();
    }

    protected createAboutSection(props: ArkAboutDialogProps): HTMLElement {
        const section = this.createSection('arkcode-about-about', 'About');
        section.append(
            this.createText('arkcode-about-dialog-name', props.applicationName),
            this.versionNode = this.createText('arkcode-about-dialog-version', props.version ? `Version ${props.version}` : 'Version unknown')
        );
        const releaseRow = this.createRow('Release', '');
        this.releaseNode = releaseRow.value;
        section.append(releaseRow.row);
        const prefixRow = this.createRow('Installed prefix', '');
        this.prefixRow = prefixRow.row;
        this.prefixNode = prefixRow.value;
        section.append(prefixRow.row);
        section.append(this.createRepositoryButton());
        return section;
    }

    protected createUpdatesSection(): HTMLElement {
        const section = this.createSection('arkcode-about-updates', 'IDE updates');
        const controls = document.createElement('div');
        controls.classList.add('arkcode-about-update-controls');
        this.checkButton = this.createActionButton('Check for updates', false, 'arkcode-about-check');
        this.checkButton.addEventListener('click', () => void this.runCheck());
        const checkboxLabel = document.createElement('label');
        checkboxLabel.classList.add('arkcode-about-prerelease');
        this.prereleaseCheckbox = document.createElement('input');
        this.prereleaseCheckbox.type = 'checkbox';
        this.prereleaseCheckbox.checked = this.includePrerelease;
        this.prereleaseCheckbox.addEventListener('change', () => {
            this.includePrerelease = this.prereleaseCheckbox.checked;
            this.checkResult = undefined;
            this.render();
        });
        const checkboxText = document.createElement('span');
        checkboxText.textContent = 'Include pre-releases';
        checkboxLabel.append(this.prereleaseCheckbox, checkboxText);
        controls.append(this.checkButton, checkboxLabel);
        section.append(controls);

        this.candidateNode = document.createElement('div');
        this.candidateNode.classList.add('arkcode-about-candidate');
        section.append(this.candidateNode);

        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-actions');
        this.updateButton = this.createActionButton('Update', true, 'arkcode-about-update');
        this.updateButton.addEventListener('click', () => void this.runUpdate());
        this.restartButton = this.createActionButton('Restart to Update', true, 'arkcode-about-restart');
        this.restartButton.addEventListener('click', () => this.requestConfirm('restart'));
        this.cancelButton = this.createActionButton('Cancel update', false, 'arkcode-about-cancel');
        this.cancelButton.addEventListener('click', () => void this.runCancel());
        this.rollbackButton = this.createActionButton('Roll back', false, 'arkcode-about-rollback');
        this.rollbackButton.addEventListener('click', () => this.requestConfirm('rollback'));
        actions.append(this.updateButton, this.restartButton, this.cancelButton, this.rollbackButton);
        section.append(actions);

        this.jobNode = document.createElement('div');
        this.jobNode.classList.add('arkcode-about-job');
        section.append(this.jobNode);

        this.confirmNode = document.createElement('div');
        this.confirmNode.classList.add('arkcode-about-confirm');
        section.append(this.confirmNode);

        this.errorNode = document.createElement('div');
        this.errorNode.classList.add('arkcode-about-error');
        section.append(this.errorNode);

        this.logNode = document.createElement('div');
        this.logNode.classList.add('arkcode-about-log');
        section.append(this.logNode);
        return section;
    }

    protected createSection(className: string, headingText: string): HTMLElement {
        const section = document.createElement('section');
        section.classList.add('arkcode-about-section', className);
        const heading = document.createElement('h3');
        heading.classList.add('arkcode-about-heading');
        heading.textContent = headingText;
        section.append(heading);
        return section;
    }

    protected createText(className: string, text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add(className);
        node.textContent = text;
        return node;
    }

    protected createRow(label: string, value: string): { row: HTMLElement; value: HTMLElement } {
        const row = document.createElement('div');
        row.classList.add('arkcode-about-row');
        const labelNode = document.createElement('span');
        labelNode.classList.add('arkcode-about-label');
        labelNode.textContent = label;
        const valueNode = document.createElement('span');
        valueNode.classList.add('arkcode-about-value');
        valueNode.textContent = value;
        row.append(labelNode, valueNode);
        return { row, value: valueNode };
    }

    protected createActionButton(text: string, primary: boolean, extraClass: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.classList.add('theia-button', extraClass);
        if (!primary) {
            button.classList.add('secondary');
        }
        button.textContent = text;
        return button;
    }

    protected createRepositoryButton(): HTMLButtonElement {
        const button = this.createActionButton('Open Repository', false, 'arkcode-about-dialog-repository');
        button.addEventListener('click', () => this.openRepository());
        return button;
    }

    protected setVisible(element: HTMLElement, visible: boolean): void {
        element.style.display = visible ? '' : 'none';
    }

    protected startPolling(): void {
        if (this.pollTimer || this.dialogDisposed) {
            return;
        }
        void this.refresh();
        this.pollTimer = setInterval(() => void this.refresh(), POLL_INTERVAL_MS);
    }

    protected stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
    }

    protected async refresh(): Promise<void> {
        if (this.refreshing || this.dialogDisposed) {
            return;
        }
        this.refreshing = true;
        try {
            const state = await this.service.getState();
            if (this.dialogDisposed) {
                return;
            }
            this.state = state;
            let job = state.job;
            if (job && isActiveJob(job)) {
                try {
                    const detailed = await this.service.getJob(job.jobId);
                    if (detailed) {
                        job = detailed;
                    }
                } catch {
                    // Keep the job from the state response when the single job read fails.
                }
            }
            if (this.dialogDisposed) {
                return;
            }
            this.job = job;
            this.render();
        } catch (error) {
            if (!this.dialogDisposed) {
                this.errorMessage = this.describeError(error);
                this.render();
            }
        } finally {
            this.refreshing = false;
        }
    }

    protected async runCheck(): Promise<void> {
        if (this.busyAction) {
            return;
        }
        this.busyAction = 'check';
        this.errorMessage = null;
        this.pendingConfirm = null;
        this.render();
        try {
            const result = await this.service.checkForUpdate({ allowPrerelease: this.includePrerelease });
            if (this.dialogDisposed) {
                return;
            }
            this.checkResult = result;
            if (!result.ok) {
                this.errorMessage = result.reason ?? 'The update check failed.';
            }
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                this.render();
            }
        }
    }

    protected currentCandidate(): IdeCandidate | null {
        const candidate = this.checkResult?.candidate;
        if (!candidate || candidate.compatible === false) {
            return null;
        }
        return candidate;
    }

    protected candidateIsNewer(): boolean {
        const candidate = this.currentCandidate();
        if (!candidate) {
            return false;
        }
        const current = this.checkResult?.current ?? this.state?.version;
        return Boolean(current && candidate.version !== current);
    }

    protected async runUpdate(): Promise<void> {
        const candidate = this.currentCandidate();
        if (!candidate || this.busyAction) {
            return;
        }
        this.busyAction = 'update';
        this.errorMessage = null;
        this.pendingConfirm = null;
        this.render();
        let started = false;
        try {
            const result = await this.service.startUpdate({
                targetVersion: candidate.version,
                allowPrerelease: this.includePrerelease
            });
            if (this.dialogDisposed) {
                return;
            }
            if (result.status === 'failed' || !result.jobId) {
                this.errorMessage = result.reason ?? 'The IDE update did not start.';
            } else {
                this.checkResult = undefined;
                started = true;
            }
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                if (started) {
                    await this.refresh();
                } else {
                    this.render();
                }
            }
        }
    }

    protected async runRollback(): Promise<void> {
        if (this.busyAction) {
            return;
        }
        this.pendingConfirm = null;
        this.busyAction = 'rollback';
        this.errorMessage = null;
        this.render();
        let started = false;
        try {
            const result = await this.service.startRollback({});
            if (this.dialogDisposed) {
                return;
            }
            if (result.status === 'failed' || !result.jobId) {
                this.errorMessage = result.reason ?? 'The IDE rollback did not start.';
            } else {
                this.checkResult = undefined;
                started = true;
            }
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                if (started) {
                    await this.refresh();
                } else {
                    this.render();
                }
            }
        }
    }

    protected async runCancel(): Promise<void> {
        const job = this.job;
        if (!job || job.status !== 'ready' || this.busyAction) {
            return;
        }
        this.busyAction = 'cancel';
        this.errorMessage = null;
        this.pendingConfirm = null;
        this.render();
        try {
            const result = await this.service.cancel(job.jobId);
            if (this.dialogDisposed) {
                return;
            }
            if (!result.cancelled) {
                this.errorMessage = result.reason ?? 'The staged IDE update could not be cancelled.';
            }
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                await this.refresh();
            }
        }
    }

    protected requestConfirm(kind: PendingConfirm): void {
        if (this.busyAction) {
            return;
        }
        this.pendingConfirm = kind;
        this.errorMessage = null;
        this.render();
    }

    protected async confirmRestart(): Promise<void> {
        const job = this.job;
        if (!job || this.busyAction) {
            return;
        }
        this.pendingConfirm = null;
        this.busyAction = 'restart';
        this.errorMessage = null;
        this.render();
        try {
            const result = await this.service.restart(job.jobId);
            if (this.dialogDisposed) {
                return;
            }
            if (!result.restarting) {
                this.errorMessage = result.reason ?? 'The IDE restart did not start.';
            } else {
                this.restartRequested = true;
            }
        } catch (error) {
            this.errorMessage = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                this.render();
            }
        }
    }

    protected render(): void {
        if (this.dialogDisposed) {
            return;
        }
        this.renderAbout();
        this.renderControls();
        this.renderCandidate();
        this.renderJob();
        this.renderConfirm();
        this.renderMessages();
    }

    protected renderAbout(): void {
        const state = this.state;
        const version = state?.version || this.fallbackVersion;
        this.versionNode.textContent = version ? `Version ${version}` : 'Version unknown';
        if (!state) {
            this.releaseNode.textContent = 'Reading installation state…';
        } else if (state.releasePath) {
            this.releaseNode.textContent = state.releasePath;
        } else {
            this.releaseNode.textContent = 'Source checkout';
        }
        const prefix = state?.installPrefix ?? null;
        this.prefixNode.textContent = prefix ?? '';
        this.setVisible(this.prefixRow, Boolean(prefix));
    }

    protected renderControls(): void {
        const busy = this.busyAction !== null;
        const installed = Boolean(this.state?.installed);
        this.checkButton.disabled = busy || !installed;
        this.checkButton.textContent = this.busyAction === 'check' ? 'Checking…' : 'Check for updates';
        this.prereleaseCheckbox.checked = this.includePrerelease;
        this.prereleaseCheckbox.disabled = busy;

        const blocking = isBlockingJob(this.job);
        const showUpdate = this.candidateIsNewer();
        this.setVisible(this.updateButton, showUpdate);
        this.updateButton.disabled = busy || !installed || blocking;
        this.updateButton.textContent = this.busyAction === 'update' ? 'Starting…' : 'Update';

        const canRollback = Boolean(this.state?.ide?.previous);
        this.setVisible(this.rollbackButton, canRollback);
        this.rollbackButton.disabled = busy || !installed || blocking || !canRollback;
        this.rollbackButton.textContent = this.busyAction === 'rollback' ? 'Starting…' : 'Roll back';

        const job = this.job;
        const ready = Boolean(job && job.jobId && (job.status === 'ready' || job.restartRequired === true));
        this.setVisible(this.restartButton, ready);
        this.restartButton.disabled = busy || !ready || this.restartRequested;
        this.restartButton.textContent = this.restartRequested
            ? 'Restart requested'
            : this.busyAction === 'restart' ? 'Restarting…' : 'Restart to Update';

        const cancellable = Boolean(job && job.jobId && job.status === 'ready');
        this.setVisible(this.cancelButton, cancellable);
        this.cancelButton.disabled = busy || !cancellable;
        this.cancelButton.textContent = this.busyAction === 'cancel' ? 'Cancelling…' : 'Cancel update';
    }

    protected renderCandidate(): void {
        const node = this.candidateNode;
        node.replaceChildren();
        if (this.busyAction === 'check') {
            node.append(this.createNote('Checking the release feed…'));
            this.setVisible(node, true);
            return;
        }
        const result = this.checkResult;
        if (!result) {
            this.setVisible(node, false);
            return;
        }
        if (!result.ok) {
            this.setVisible(node, false);
            return;
        }
        this.setVisible(node, true);
        const candidate = result.candidate;
        if (candidate) {
            const line = document.createElement('div');
            line.classList.add('arkcode-about-candidate-line');
            const version = document.createElement('strong');
            version.textContent = `Available: ${candidate.version}`;
            const details = document.createElement('span');
            const size = typeof candidate.size === 'number' ? formatMegabytes(candidate.size) : 'unknown size';
            const source = candidate.source ?? 'unknown source';
            details.textContent = ` · ${size} · ${source}${candidate.archive ? ` · ${candidate.archive}` : ''}`;
            line.append(version, details);
            node.append(line);
            if (candidate.compatible === false) {
                const badge = document.createElement('span');
                badge.classList.add('arkcode-about-badge', 'incompatible');
                badge.textContent = 'Incompatible';
                node.append(badge);
            }
            if (candidate.reason) {
                node.append(this.createNote(candidate.reason));
            }
        } else {
            const reason = result.reason ?? `Up to date: ${result.current ?? this.state?.version ?? ''}`;
            node.append(this.createNote(reason));
        }
        if (result.checkedAt) {
            node.append(this.createNote(`Checked ${this.formatTimestamp(result.checkedAt)}`));
        }
    }

    protected renderJob(): void {
        const node = this.jobNode;
        const job = this.job;
        if (!job) {
            node.replaceChildren();
            node.classList.remove('active');
            this.setVisible(node, false);
            return;
        }
        this.setVisible(node, true);
        node.replaceChildren();
        const active = isActiveJob(job);
        node.classList.toggle('active', active);
        const head = document.createElement('div');
        head.classList.add('arkcode-about-job-head');
        const title = document.createElement('strong');
        title.textContent = `${job.action === 'rollback' ? 'Roll back' : 'Update'} · ${job.status}`;
        head.append(title);
        if (job.phase) {
            head.append(this.createNote(`Phase: ${formatPhase(job.phase)}`));
        }
        if (job.targetVersion) {
            head.append(this.createNote(`Target: ${job.targetVersion}`));
        }
        const startedAt = job.startedAt ? Date.parse(job.startedAt) : Number.NaN;
        if (Number.isFinite(startedAt)) {
            const finishedAt = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
            const end = Number.isFinite(finishedAt) ? finishedAt : Date.now();
            head.append(this.createNote(`${active ? 'Elapsed' : 'Duration'} ${formatDuration(end - startedAt)}`));
        }
        node.append(head);
        if (job.message) {
            node.append(this.createNote(job.message));
        }
        if (active && job.logPath) {
            const logHint = this.createNote(`Log: ${job.logPath}`);
            logHint.classList.add('arkcode-about-log');
            logHint.title = job.logPath;
            node.append(logHint);
        }
        const progress = job.progress;
        const received = progress?.receivedBytes ?? 0;
        const total = progress?.totalBytes ?? 0;
        if (received > 0 || total > 0) {
            const progressText = total > 0
                ? `${formatMegabytes(received)} / ${formatMegabytes(total)} · ${Math.min(100, Math.round((received / total) * 100))}%`
                : `${formatMegabytes(received)} / unknown`;
            node.append(this.createProgress(progressText, total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null));
        }
        const steps = document.createElement('div');
        steps.classList.add('arkcode-about-steps');
        for (const row of buildSteps(job)) {
            const line = document.createElement('div');
            line.classList.add('arkcode-about-step', row.state);
            const name = document.createElement('span');
            name.classList.add('arkcode-about-step-name');
            name.textContent = row.label;
            const state = document.createElement('span');
            state.classList.add('arkcode-about-step-state', row.state);
            state.textContent = STEP_STATE_LABELS[row.state];
            line.append(name, state);
            if (row.message) {
                const message = document.createElement('span');
                message.classList.add('arkcode-about-step-message');
                message.textContent = row.message;
                line.append(message);
            }
            steps.append(line);
        }
        node.append(steps);
    }

    protected renderConfirm(): void {
        const node = this.confirmNode;
        const key = this.pendingConfirm ? `${this.pendingConfirm}:${this.job?.jobId ?? ''}:${this.job?.targetVersion ?? ''}:${this.state?.ide.previous ?? ''}` : '';
        if (key === this.renderedConfirmKey) {
            return;
        }
        this.renderedConfirmKey = key;
        node.replaceChildren();
        if (!this.pendingConfirm) {
            this.setVisible(node, false);
            return;
        }
        this.setVisible(node, true);
        const text = document.createElement('p');
        text.classList.add('arkcode-about-confirm-text');
        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-confirm-actions');
        if (this.pendingConfirm === 'restart') {
            const target = this.job?.targetVersion ?? 'the staged release';
            text.textContent = `Restart into Ark Code IDE ${target}? The IDE will restart and this window closes.`;
            const confirm = this.createActionButton('Restart Now', true, 'arkcode-about-confirm-restart');
            confirm.disabled = this.busyAction !== null;
            confirm.addEventListener('click', () => void this.confirmRestart());
            const cancel = this.createActionButton('Cancel', false, 'arkcode-about-confirm-cancel');
            cancel.addEventListener('click', () => {
                this.pendingConfirm = null;
                this.render();
            });
            actions.append(confirm, cancel);
        } else {
            const previous = this.state?.ide.previous;
            text.textContent = `Roll back to the previous Ark Code IDE release${previous ? ` (${previous})` : ''}? The IDE will restart into that release.`;
            const confirm = this.createActionButton('Roll back', true, 'arkcode-about-confirm-rollback');
            confirm.disabled = this.busyAction !== null;
            confirm.addEventListener('click', () => void this.runRollback());
            const cancel = this.createActionButton('Cancel', false, 'arkcode-about-confirm-cancel');
            cancel.addEventListener('click', () => {
                this.pendingConfirm = null;
                this.render();
            });
            actions.append(confirm, cancel);
        }
        node.append(text, actions);
    }

    protected renderMessages(): void {
        const job = this.job;
        const failure = Boolean(this.errorMessage) || job?.status === 'failed' || job?.status === 'rolled-back' || Boolean(job?.error);
        const error = this.errorMessage ?? job?.error ?? this.state?.message ?? '';
        this.errorNode.textContent = error;
        this.setVisible(this.errorNode, Boolean(error));
        const logPath = failure ? job?.logPath ?? null : null;
        this.logNode.textContent = logPath ? `Log: ${logPath}` : '';
        this.logNode.title = logPath ?? '';
        this.setVisible(this.logNode, Boolean(logPath));
    }

    protected createNote(text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add('arkcode-about-note');
        node.textContent = text;
        return node;
    }

    protected createProgress(text: string, percent: number | null): HTMLElement {
        const container = document.createElement('div');
        container.classList.add('arkcode-about-progress');
        const track = document.createElement('div');
        track.classList.add('arkcode-about-progress-track');
        const fill = document.createElement('span');
        fill.classList.add('arkcode-about-progress-fill');
        if (percent !== null) {
            fill.style.width = `${percent}%`;
        }
        track.append(fill);
        const label = document.createElement('span');
        label.classList.add('arkcode-about-progress-text');
        label.textContent = text;
        container.append(track, label);
        return container;
    }

    protected formatTimestamp(value: string): string {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
    }

    protected describeError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
