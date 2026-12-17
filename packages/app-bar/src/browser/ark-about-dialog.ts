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
const INSTALLED_DESCRIPTION = 'Runs from a packaged release installed on this computer.';
const SOURCE_DESCRIPTION = 'Runs from local source files. Source changes or removal cannot affect an installed release.';
const STEPS = [
    { id: 'check', label: 'Check', phases: ['resolving'] },
    { id: 'download', label: 'Download', phases: ['downloading'] },
    { id: 'verify', label: 'Verify', phases: ['verifying', 'validating'] },
    { id: 'install', label: 'Install', phases: ['staging'] },
    { id: 'restart', label: 'Restart', phases: ['switching', 'health-check'] }
] as const;
const PHASE_ORDER = ['resolving', 'downloading', 'verifying', 'staging', 'validating', 'switching', 'health-check', 'committed', 'ready'];

type StepState = 'pending' | 'active' | 'done' | 'failed';
type BusyAction = 'check' | 'update' | 'rollback' | 'cancel' | 'restart';
type PendingConfirm = 'restart' | 'rollback';
type ChipTone = 'active' | 'success' | 'warning' | 'error' | 'muted';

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
    startedAt?: string;
    finishedAt?: string;
}

interface DetailRow {
    label: string;
    value: string;
    isPath?: boolean;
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
        const starts = matching.map(entry => entry.startedAt).filter((value): value is string => Boolean(value)).sort();
        const finishes = matching.map(entry => entry.finishedAt).filter((value): value is string => Boolean(value)).sort();
        const finishedAll = matching.length > 0 && matching.every(entry => entry.finishedAt);
        return {
            id: definition.id,
            label: definition.label,
            state: stepState(job, definition.phases, matching),
            message: messages.length > 0 ? messages.join(' · ') : undefined,
            startedAt: starts[0],
            finishedAt: finishedAll ? finishes[finishes.length - 1] : undefined
        };
    });
}

function failedStepLabel(job: IdeUpdateJob): string {
    const phase = job.phase ?? '';
    const definition = STEPS.find(item => (item.phases as readonly string[]).includes(phase));
    if (definition) {
        return definition.label;
    }
    const recorded = readStepEntries(job.steps);
    const lastOpen = [...recorded].reverse().find(entry => !entry.finishedAt) ?? [...recorded].reverse()[0];
    if (lastOpen?.phase) {
        const lastPhase = lastOpen.phase;
        const lastDefinition = STEPS.find(item => (item.phases as readonly string[]).includes(lastPhase));
        if (lastDefinition) {
            return lastDefinition.label;
        }
    }
    return 'Unknown step';
}

function formatMegabytes(bytes: number): string {
    return `${(bytes / MEGABYTE).toFixed(1)} MB`;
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

function formatClock(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
        ? value
        : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function versionFromPath(value: string): string {
    const trimmed = value.replace(/[\\/]+$/, '');
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : value;
}

function isActiveJob(job: IdeUpdateJob): boolean {
    return job.status === 'running' || job.status === 'queued' || job.status === 'pending';
}

function isBlockingJob(job: IdeUpdateJob | null): boolean {
    return Boolean(job && (isActiveJob(job) || job.status === 'ready'));
}

function jobTitle(job: IdeUpdateJob): string {
    const target = job.targetVersion ? ` ${job.targetVersion}` : '';
    switch (job.status) {
        case 'ready':
            return 'Waiting for restart';
        case 'failed':
            return job.action === 'rollback' ? 'Roll back failed' : 'Update failed';
        case 'rolled-back':
            return 'Rolled back';
        case 'succeeded':
            return job.action === 'rollback' ? 'Rolled back' : `Updated${target}`;
        case 'cancelled':
            return 'Update cancelled';
        default:
            return job.action === 'rollback' ? `Rolling back${target}` : `Updating${target}`;
    }
}

function jobChip(job: IdeUpdateJob): { tone: ChipTone; label: string } {
    switch (job.status) {
        case 'queued':
            return { tone: 'active', label: 'Queued' };
        case 'running':
            return { tone: 'active', label: 'In progress' };
        case 'ready':
            return { tone: 'warning', label: 'Ready to restart' };
        case 'succeeded':
            return { tone: 'success', label: 'Completed' };
        case 'failed':
            return { tone: 'error', label: 'Failed' };
        case 'rolled-back':
            return { tone: 'warning', label: 'Rolled back' };
        case 'cancelled':
            return { tone: 'muted', label: 'Cancelled' };
        default:
            return { tone: 'muted', label: job.status };
    }
}

function elapsedText(job: IdeUpdateJob): string {
    const startedAt = job.startedAt ? Date.parse(job.startedAt) : Number.NaN;
    if (!Number.isFinite(startedAt)) {
        return '';
    }
    const finishedAt = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
    const end = Number.isFinite(finishedAt) ? finishedAt : Date.now();
    const label = Number.isFinite(finishedAt) ? 'Duration' : 'Elapsed';
    return `${label} ${formatDuration(end - startedAt)}`;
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
    protected checkError: string | null = null;
    protected actionError: string | null = null;
    protected busyAction: BusyAction | null = null;
    protected pendingConfirm: PendingConfirm | null = null;
    protected includePrerelease = true;
    protected restartRequested = false;
    protected restartError: string | null = null;
    protected dialogDisposed = false;
    protected refreshing = false;
    protected pollTimer: ReturnType<typeof setInterval> | undefined;
    protected lastJobId: string | null = null;

    protected feedbackKey: string | null = null;
    protected jobKey: string | null = null;
    protected detailsKey: string | null = null;
    protected rollbackKey: string | null = null;
    protected messageKey: string | null = null;

    protected versionNode!: HTMLElement;
    protected originBadge!: HTMLElement;
    protected heroDescription!: HTMLElement;
    protected checkButton!: HTMLButtonElement;
    protected checkSpinner!: HTMLElement;
    protected checkButtonLabel!: HTMLElement;
    protected prereleaseCheckbox!: HTMLInputElement;
    protected prereleaseLabel!: HTMLElement;
    protected sourceNote!: HTMLElement;
    protected feedbackNode!: HTMLElement;
    protected messageNode!: HTMLElement;
    protected rollbackFooter!: HTMLElement;
    protected jobCard!: HTMLElement;
    protected jobElapsedNode: HTMLElement | undefined;
    protected detailsBody!: HTMLElement;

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
        scroll.append(
            this.createHeroSection(props),
            this.createUpdatesCard(),
            this.createJobCard(),
            this.createDetailsSection()
        );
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

    protected createHeroSection(props: ArkAboutDialogProps): HTMLElement {
        const hero = document.createElement('section');
        hero.classList.add('arkcode-about-card', 'arkcode-about-hero', 'arkcode-about-about');
        const main = document.createElement('div');
        main.classList.add('arkcode-about-hero-main');
        const top = document.createElement('div');
        top.classList.add('arkcode-about-hero-top');
        const title = document.createElement('h2');
        title.classList.add('arkcode-about-title', 'arkcode-about-dialog-name');
        title.textContent = props.applicationName || 'Ark Code';
        this.originBadge = document.createElement('span');
        this.originBadge.classList.add('arkcode-about-badge', 'origin-pending');
        this.originBadge.textContent = 'Checking…';
        top.append(title, this.originBadge);
        this.versionNode = this.createText('arkcode-about-dialog-version', props.version ? `Version ${props.version}` : 'Version unknown');
        this.versionNode.classList.add('arkcode-about-version');
        this.heroDescription = document.createElement('p');
        this.heroDescription.classList.add('arkcode-about-hero-description');
        this.heroDescription.textContent = 'Reading installation state…';
        main.append(top, this.versionNode, this.heroDescription);

        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-hero-actions');
        const repository = this.createActionButton('Open Repository', 'ghost', 'arkcode-about-dialog-repository');
        repository.classList.add('arkcode-about-link-button');
        repository.title = 'Open the Ark Code repository in your browser';
        repository.addEventListener('click', () => this.openRepository());
        actions.append(repository);
        hero.append(main, actions);
        return hero;
    }

    protected createUpdatesCard(): HTMLElement {
        const card = document.createElement('section');
        card.classList.add('arkcode-about-card', 'arkcode-about-updates');
        const head = document.createElement('div');
        head.classList.add('arkcode-about-card-head');
        const heading = document.createElement('h3');
        heading.classList.add('arkcode-about-card-title');
        heading.textContent = 'Updates';
        const description = document.createElement('p');
        description.classList.add('arkcode-about-card-description');
        description.textContent = 'Check the release feed for a newer Ark Code release. Updates install alongside the running version and restart into it after your confirmation.';
        head.append(heading, description);

        this.sourceNote = document.createElement('p');
        this.sourceNote.classList.add('arkcode-about-source-note');
        this.setVisible(this.sourceNote, false);

        const controls = document.createElement('div');
        controls.classList.add('arkcode-about-controls');
        this.checkButton = this.createActionButton('', 'secondary', 'arkcode-about-check');
        this.checkSpinner = document.createElement('span');
        this.checkSpinner.classList.add('arkcode-about-spinner');
        this.checkSpinner.setAttribute('aria-hidden', 'true');
        this.setVisible(this.checkSpinner, false);
        this.checkButtonLabel = document.createElement('span');
        this.checkButtonLabel.textContent = 'Check for updates';
        this.checkButton.append(this.checkSpinner, this.checkButtonLabel);
        this.checkButton.addEventListener('click', () => void this.runCheck());

        this.prereleaseLabel = document.createElement('label');
        this.prereleaseLabel.classList.add('arkcode-about-checkbox');
        this.prereleaseCheckbox = document.createElement('input');
        this.prereleaseCheckbox.type = 'checkbox';
        this.prereleaseCheckbox.checked = this.includePrerelease;
        this.prereleaseCheckbox.addEventListener('change', () => {
            this.includePrerelease = this.prereleaseCheckbox.checked;
            this.checkResult = undefined;
            this.checkError = null;
            this.render();
        });
        const checkboxText = document.createElement('span');
        checkboxText.textContent = 'Include pre-releases';
        this.prereleaseLabel.append(this.prereleaseCheckbox, checkboxText);
        controls.append(this.checkButton, this.prereleaseLabel);

        this.feedbackNode = document.createElement('div');
        this.feedbackNode.classList.add('arkcode-about-feedback');

        this.messageNode = document.createElement('div');
        this.setVisible(this.messageNode, false);

        this.rollbackFooter = document.createElement('div');
        this.rollbackFooter.classList.add('arkcode-about-card-footer');
        this.setVisible(this.rollbackFooter, false);

        card.append(head, this.sourceNote, controls, this.feedbackNode, this.messageNode, this.rollbackFooter);
        return card;
    }

    protected createJobCard(): HTMLElement {
        this.jobCard = document.createElement('section');
        this.jobCard.classList.add('arkcode-about-card', 'arkcode-about-job-card');
        this.setVisible(this.jobCard, false);
        return this.jobCard;
    }

    protected createDetailsSection(): HTMLElement {
        const details = document.createElement('details');
        details.classList.add('arkcode-about-details');
        const summary = document.createElement('summary');
        const chevron = document.createElement('span');
        chevron.classList.add('arkcode-about-details-chevron');
        chevron.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = 'Installation details';
        summary.append(chevron, label);
        this.detailsBody = document.createElement('div');
        this.detailsBody.classList.add('arkcode-about-details-body');
        details.append(summary, this.detailsBody);
        return details;
    }

    protected createText(className: string, text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add(className);
        node.textContent = text;
        return node;
    }

    protected createActionButton(text: string, variant: 'primary' | 'secondary' | 'ghost' | 'danger', extraClass?: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.classList.add('arkcode-about-button', variant);
        if (extraClass) {
            button.classList.add(extraClass);
        }
        button.textContent = text;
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
            const jobId = job?.jobId ?? null;
            if (jobId !== this.lastJobId) {
                this.lastJobId = jobId;
                this.restartRequested = false;
                this.restartError = null;
                if (this.pendingConfirm === 'restart') {
                    this.pendingConfirm = null;
                }
            }
            this.job = job;
            this.render();
        } catch (error) {
            if (!this.dialogDisposed) {
                this.actionError = this.describeError(error);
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
        if (!this.isInstalled()) {
            this.actionError = 'Updates require an installed release.';
            this.render();
            return;
        }
        this.busyAction = 'check';
        this.checkError = null;
        this.actionError = null;
        this.pendingConfirm = null;
        this.render();
        try {
            const result = await this.service.checkForUpdate({ allowPrerelease: this.includePrerelease });
            if (this.dialogDisposed) {
                return;
            }
            if (!result.ok) {
                this.checkResult = undefined;
                this.checkError = result.reason ?? 'The update check failed.';
            } else {
                this.checkResult = result;
                this.checkError = null;
            }
        } catch (error) {
            this.checkError = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                this.render();
            }
        }
    }

    protected currentCandidate(): IdeCandidate | null {
        const candidate = this.checkResult?.candidate;
        if (!candidate) {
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

    protected async runUpdate(targetVersion?: string): Promise<void> {
        if (this.busyAction) {
            return;
        }
        if (!this.isInstalled()) {
            this.actionError = 'Updates require an installed release.';
            this.render();
            return;
        }
        if (isBlockingJob(this.job)) {
            this.actionError = 'Another update is already in progress. Wait for it to finish or cancel the staged update before starting another.';
            this.render();
            return;
        }
        const candidate = this.currentCandidate();
        if (candidate && candidate.compatible === false && (!targetVersion || targetVersion === candidate.version)) {
            this.actionError = candidate.reason ?? 'This release is not compatible with the running version.';
            this.render();
            return;
        }
        const version = targetVersion ?? candidate?.version;
        if (!version) {
            this.actionError = 'Check for updates before starting an update.';
            this.render();
            return;
        }
        this.busyAction = 'update';
        this.actionError = null;
        this.checkError = null;
        this.pendingConfirm = null;
        this.restartError = null;
        this.render();
        let started = false;
        try {
            const result = await this.service.startUpdate({
                targetVersion: version,
                allowPrerelease: this.includePrerelease
            });
            if (this.dialogDisposed) {
                return;
            }
            if (result.status === 'failed' || !result.jobId) {
                this.actionError = result.reason ?? 'The Ark Code update did not start.';
            } else {
                this.checkResult = undefined;
                started = true;
            }
        } catch (error) {
            this.actionError = this.describeError(error);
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
        if (!this.isInstalled()) {
            this.actionError = 'Updates require an installed release.';
            this.render();
            return;
        }
        if (isBlockingJob(this.job)) {
            this.actionError = 'Another update is already in progress. Wait for it to finish or cancel the staged update before starting another.';
            this.render();
            return;
        }
        this.pendingConfirm = null;
        this.busyAction = 'rollback';
        this.actionError = null;
        this.checkError = null;
        this.restartError = null;
        this.render();
        let started = false;
        try {
            const result = await this.service.startRollback({});
            if (this.dialogDisposed) {
                return;
            }
            if (result.status === 'failed' || !result.jobId) {
                this.actionError = result.reason ?? 'The Ark Code rollback did not start.';
            } else {
                this.checkResult = undefined;
                started = true;
            }
        } catch (error) {
            this.actionError = this.describeError(error);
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
        this.actionError = null;
        this.pendingConfirm = null;
        this.render();
        try {
            const result = await this.service.cancel(job.jobId);
            if (this.dialogDisposed) {
                return;
            }
            if (!result.cancelled) {
                this.actionError = result.reason ?? 'The staged Ark Code update could not be cancelled.';
            }
        } catch (error) {
            this.actionError = this.describeError(error);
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
        this.actionError = null;
        this.restartError = null;
        this.render();
    }

    protected async confirmRestart(): Promise<void> {
        const job = this.job;
        if (!job || this.busyAction) {
            return;
        }
        this.pendingConfirm = null;
        this.busyAction = 'restart';
        this.actionError = null;
        this.restartError = null;
        this.render();
        try {
            const result = await this.service.restart(job.jobId);
            if (this.dialogDisposed) {
                return;
            }
            if (!result.restarting) {
                this.restartRequested = false;
                this.restartError = result.reason ?? 'The Ark Code restart did not start.';
            } else {
                this.restartRequested = true;
            }
        } catch (error) {
            this.restartRequested = false;
            this.restartError = this.describeError(error);
        } finally {
            this.busyAction = null;
            if (!this.dialogDisposed) {
                this.render();
            }
        }
    }

    protected isInstalled(): boolean {
        return Boolean(this.state?.installed) && this.state?.origin !== 'source';
    }

    protected render(): void {
        if (this.dialogDisposed) {
            return;
        }
        this.renderHero();
        this.renderUpdates();
        this.renderJob();
        this.renderDetails();
    }

    protected renderHero(): void {
        const state = this.state;
        const version = state?.version || this.fallbackVersion;
        this.versionNode.textContent = version ? `Version ${version}` : 'Version unknown';
        if (!state) {
            this.setOriginBadge('origin-pending', 'Checking…');
            this.heroDescription.textContent = 'Reading installation state…';
            return;
        }
        const installed = state.origin === 'installed';
        this.setOriginBadge(installed ? 'origin-installed' : 'origin-source', installed ? 'Installed release' : 'Source build');
        this.heroDescription.textContent = installed ? INSTALLED_DESCRIPTION : SOURCE_DESCRIPTION;
    }

    protected setOriginBadge(className: string, text: string): void {
        this.originBadge.classList.remove('origin-installed', 'origin-source', 'origin-pending');
        this.originBadge.classList.add(className);
        this.originBadge.textContent = text;
    }

    protected renderUpdates(): void {
        const installed = this.isInstalled();
        const busy = this.busyAction !== null;
        const blocking = isBlockingJob(this.job);
        const showSourceNote = Boolean(this.state) && !installed;
        this.setVisible(this.sourceNote, showSourceNote);
        if (showSourceNote) {
            this.sourceNote.textContent = 'Updates require an installed release. This copy runs from local source files.';
        }
        this.checkButton.disabled = busy || !installed || blocking;
        this.setVisible(this.checkSpinner, this.busyAction === 'check');
        this.checkButtonLabel.textContent = this.busyAction === 'check' ? 'Checking…' : 'Check for updates';
        this.prereleaseCheckbox.checked = this.includePrerelease;
        this.prereleaseCheckbox.disabled = busy || !installed;
        this.prereleaseLabel.classList.toggle('disabled', busy || !installed);
        this.renderFeedback();
        this.renderMessage();
        this.renderRollbackFooter();
    }

    protected renderFeedback(): void {
        const blocking = isBlockingJob(this.job);
        const key = JSON.stringify([
            this.busyAction,
            this.checkError,
            this.checkResult,
            this.state?.version,
            this.state?.installed,
            this.state?.origin,
            blocking
        ]);
        if (key === this.feedbackKey) {
            return;
        }
        this.feedbackKey = key;
        const node = this.feedbackNode;
        node.replaceChildren();
        if (this.busyAction === 'check') {
            node.append(this.createLoading('Checking the release feed…'));
            return;
        }
        if (this.checkError) {
            node.append(this.createErrorBox('Update check failed', this.checkError));
            return;
        }
        const result = this.checkResult;
        if (!result) {
            return;
        }
        if (!result.ok) {
            node.append(this.createErrorBox('Update check failed', result.reason ?? 'The update check failed.'));
            return;
        }
        const candidate = result.candidate;
        const current = result.current ?? this.state?.version ?? '';
        if (candidate && candidate.version !== current) {
            node.append(this.createCandidatePanel(candidate));
            return;
        }
        const checked = result.checkedAt ? ` Checked ${this.formatTimestamp(result.checkedAt)}.` : '';
        const reason = result.reason ? ` ${result.reason}` : '';
        const summary = `${current ? `Version ${current} is the newest release.` : 'No newer release is available.'}${checked}${reason}`;
        node.append(this.createInlineMessage('success', '✓', 'Up to date', summary));
    }

    protected createCandidatePanel(candidate: IdeCandidate): HTMLElement {
        const panel = document.createElement('div');
        panel.classList.add('arkcode-about-candidate');
        const head = document.createElement('div');
        head.classList.add('arkcode-about-candidate-head');
        const title = document.createElement('strong');
        title.classList.add('arkcode-about-candidate-title');
        title.textContent = `Version ${candidate.version} available`;
        head.append(title);
        if (candidate.compatible === false) {
            const badge = document.createElement('span');
            badge.classList.add('arkcode-about-badge', 'badge-error');
            badge.textContent = 'Incompatible';
            head.append(badge);
        }
        panel.append(head);

        const meta = document.createElement('div');
        meta.classList.add('arkcode-about-candidate-meta');
        const size = typeof candidate.size === 'number' ? formatMegabytes(candidate.size) : 'unknown size';
        const source = candidate.source ?? 'unknown source';
        const sizeNode = document.createElement('span');
        sizeNode.textContent = size;
        const sourceNode = document.createElement('span');
        sourceNode.textContent = source;
        meta.append(sizeNode, sourceNode);
        if (candidate.archive) {
            const archive = document.createElement('code');
            archive.classList.add('arkcode-about-path');
            archive.textContent = candidate.archive;
            meta.append(archive);
        }
        panel.append(meta);

        if (candidate.compatible === false) {
            const warning = document.createElement('div');
            warning.classList.add('arkcode-about-warning-box');
            warning.textContent = candidate.reason ?? 'This release is not compatible with the running version.';
            panel.append(warning);
        }

        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-inline-actions');
        const update = this.createActionButton('', 'primary', 'arkcode-about-update');
        update.disabled = this.busyAction !== null || !this.isInstalled() || candidate.compatible === false;
        if (this.busyAction === 'update') {
            const spinner = document.createElement('span');
            spinner.classList.add('arkcode-about-spinner');
            spinner.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = 'Starting…';
            update.append(spinner, label);
        } else {
            update.textContent = `Update to ${candidate.version}`;
        }
        update.addEventListener('click', () => void this.runUpdate(candidate.version));
        actions.append(update);
        panel.append(actions);
        return panel;
    }

    protected renderMessage(): void {
        const error = this.actionError ?? this.state?.message ?? null;
        const key = error ?? '';
        if (key === this.messageKey) {
            return;
        }
        this.messageKey = key;
        const node = this.messageNode;
        node.replaceChildren();
        this.setVisible(node, Boolean(error));
        if (!error) {
            return;
        }
        const content = this.createErrorBox('Request failed', error);
        while (content.firstChild) {
            node.append(content.firstChild);
        }
        node.classList.add('arkcode-about-error-box');
        node.setAttribute('role', 'alert');
    }

    protected renderRollbackFooter(): void {
        const state = this.state;
        const installed = this.isInstalled();
        const previousPath = state?.ide?.previous ?? null;
        const show = Boolean(installed && previousPath);
        this.setVisible(this.rollbackFooter, show);
        if (!show || !previousPath) {
            this.rollbackKey = null;
            this.rollbackFooter.replaceChildren();
            return;
        }
        const version = versionFromPath(previousPath);
        const key = JSON.stringify([
            previousPath,
            version,
            this.pendingConfirm === 'rollback',
            this.busyAction,
            installed,
            isBlockingJob(this.job)
        ]);
        if (key === this.rollbackKey) {
            return;
        }
        this.rollbackKey = key;
        const node = this.rollbackFooter;
        node.replaceChildren();
        const busy = this.busyAction !== null;
        if (this.pendingConfirm === 'rollback') {
            const panel = document.createElement('div');
            panel.classList.add('arkcode-about-confirm-panel');
            const text = document.createElement('p');
            text.classList.add('arkcode-about-confirm-text');
            text.textContent = `Roll back to Version ${version}? Ark Code will restart into ${version}. The window will close and reopen.`;
            const actions = document.createElement('div');
            actions.classList.add('arkcode-about-confirm-actions');
            const confirm = this.createActionButton('', 'primary', 'arkcode-about-confirm-rollback');
            confirm.classList.add('danger');
            confirm.disabled = busy;
            confirm.textContent = this.busyAction === 'rollback' ? 'Starting…' : 'Roll back';
            confirm.addEventListener('click', () => void this.runRollback());
            const cancel = this.createActionButton('Cancel', 'secondary', 'arkcode-about-confirm-cancel');
            cancel.addEventListener('click', () => {
                this.pendingConfirm = null;
                this.render();
            });
            actions.append(confirm, cancel);
            panel.append(text, actions);
            node.append(panel);
            return;
        }
        const row = document.createElement('div');
        row.classList.add('arkcode-about-footer-row');
        const note = document.createElement('span');
        note.classList.add('arkcode-about-muted');
        note.textContent = `Previous release ${version}`;
        const rollback = this.createActionButton(`Roll back to ${version}`, 'secondary', 'arkcode-about-rollback');
        rollback.classList.add('danger');
        rollback.disabled = busy;
        rollback.addEventListener('click', () => {
            if (this.busyAction) {
                return;
            }
            this.pendingConfirm = 'rollback';
            this.actionError = null;
            this.render();
        });
        row.append(note, rollback);
        node.append(row);
    }

    protected renderJob(): void {
        const job = this.job;
        if (!job) {
            this.setVisible(this.jobCard, false);
            this.jobKey = null;
            this.jobElapsedNode = undefined;
            return;
        }
        this.setVisible(this.jobCard, true);
        const installed = this.isInstalled();
        const key = JSON.stringify([
            job.jobId,
            job.action,
            job.status,
            job.phase,
            job.targetVersion,
            job.message,
            job.error,
            job.logPath,
            job.startedAt,
            job.finishedAt,
            job.restartRequired,
            job.progress?.receivedBytes,
            job.progress?.totalBytes,
            job.steps ?? [],
            this.pendingConfirm === 'restart',
            this.busyAction,
            this.restartRequested,
            this.restartError,
            installed,
            this.state?.origin
        ]);
        if (key !== this.jobKey) {
            this.jobKey = key;
            this.buildJobCard(job);
        }
        if (this.jobElapsedNode) {
            const text = elapsedText(job);
            this.jobElapsedNode.textContent = text;
            this.setVisible(this.jobElapsedNode, Boolean(text));
        }
    }

    protected buildJobCard(job: IdeUpdateJob): void {
        const card = this.jobCard;
        card.replaceChildren();
        const ready = job.status === 'ready' || job.restartRequired === true;
        const failed = job.status === 'failed' || job.status === 'rolled-back';
        const chip = jobChip(job);

        const head = document.createElement('div');
        head.classList.add('arkcode-about-job-head');
        const headMain = document.createElement('div');
        headMain.classList.add('arkcode-about-job-head-main');
        const title = document.createElement('h3');
        title.classList.add('arkcode-about-card-title');
        title.textContent = jobTitle(job);
        const chipNode = document.createElement('span');
        chipNode.classList.add('arkcode-about-chip', chip.tone);
        chipNode.textContent = chip.label;
        headMain.append(title, chipNode);
        const meta = document.createElement('div');
        meta.classList.add('arkcode-about-job-meta');
        if (job.targetVersion) {
            const target = document.createElement('span');
            target.textContent = `Target ${job.targetVersion}`;
            meta.append(target);
        }
        this.jobElapsedNode = document.createElement('span');
        this.jobElapsedNode.textContent = elapsedText(job);
        this.setVisible(this.jobElapsedNode, Boolean(this.jobElapsedNode.textContent));
        meta.append(this.jobElapsedNode);
        head.append(headMain, meta);
        card.append(head);

        if (job.message) {
            const message = document.createElement('p');
            message.classList.add('arkcode-about-job-message');
            message.textContent = job.message;
            card.append(message);
        }

        const progress = job.progress;
        const received = progress?.receivedBytes ?? 0;
        const total = progress?.totalBytes ?? 0;
        if (received > 0 || total > 0) {
            card.append(this.createProgress(received, total));
        }

        const steps = document.createElement('ol');
        steps.classList.add('arkcode-about-steps');
        for (const row of buildSteps(job)) {
            const item = document.createElement('li');
            item.classList.add('arkcode-about-step', row.state);
            const icon = document.createElement('span');
            icon.classList.add('arkcode-about-step-icon');
            icon.setAttribute('aria-hidden', 'true');
            const body = document.createElement('div');
            body.classList.add('arkcode-about-step-body');
            const line = document.createElement('div');
            line.classList.add('arkcode-about-step-line');
            const label = document.createElement('span');
            label.classList.add('arkcode-about-step-label');
            label.textContent = row.label;
            line.append(label);
            const times = this.formatStepTimes(row);
            if (times) {
                const timeNode = document.createElement('span');
                timeNode.classList.add('arkcode-about-step-times');
                timeNode.textContent = times;
                line.append(timeNode);
            }
            body.append(line);
            if (row.message) {
                const message = document.createElement('span');
                message.classList.add('arkcode-about-step-message');
                message.textContent = row.message;
                body.append(message);
            }
            const stateLabel = document.createElement('span');
            stateLabel.classList.add('arkcode-about-sr-only');
            stateLabel.textContent = STEP_STATE_LABELS[row.state];
            item.append(icon, body, stateLabel);
            steps.append(item);
        }
        card.append(steps);

        if (job.logPath && !failed) {
            card.append(this.createLogLine(job.logPath));
        }

        if (ready && !failed) {
            card.append(this.buildReadyPanel(job));
        }
        if (failed) {
            card.append(this.buildFailurePanel(job));
        }
    }

    protected formatStepTimes(row: StepRow): string {
        if (row.startedAt && row.finishedAt) {
            return `${formatClock(row.startedAt)} – ${formatClock(row.finishedAt)}`;
        }
        if (row.startedAt) {
            return `Started ${formatClock(row.startedAt)}`;
        }
        return '';
    }

    protected buildReadyPanel(job: IdeUpdateJob): HTMLElement {
        const panel = document.createElement('div');
        panel.classList.add('arkcode-about-ready-panel');
        const title = document.createElement('strong');
        title.classList.add('arkcode-about-ready-title');
        const target = job.targetVersion || 'the new release';
        title.textContent = `Version ${target} is ready`;
        panel.append(title);
        const busy = this.busyAction !== null;
        const installed = this.isInstalled();

        if (this.restartRequested) {
            panel.append(this.createInlineMessage(
                'success',
                '✓',
                'Restart requested',
                `Ark Code is restarting into Version ${target}. This window closes and reopens.`
            ));
            return panel;
        }

        if (this.pendingConfirm === 'restart') {
            const confirm = document.createElement('div');
            confirm.classList.add('arkcode-about-confirm');
            const text = document.createElement('p');
            text.classList.add('arkcode-about-confirm-text');
            text.textContent = `Restart into Version ${target}? The window will close and reopen into the new version.`;
            const actions = document.createElement('div');
            actions.classList.add('arkcode-about-confirm-actions');
            const restartNow = this.createActionButton('', 'primary', 'arkcode-about-confirm-restart');
            restartNow.classList.add('danger');
            restartNow.disabled = busy;
            restartNow.textContent = this.busyAction === 'restart' ? 'Restarting…' : 'Restart Now';
            restartNow.addEventListener('click', () => void this.confirmRestart());
            const cancel = this.createActionButton('Cancel', 'secondary', 'arkcode-about-confirm-cancel');
            cancel.addEventListener('click', () => {
                this.pendingConfirm = null;
                this.render();
            });
            actions.append(restartNow, cancel);
            confirm.append(text, actions);
            panel.append(confirm);
            return panel;
        }

        if (this.restartError) {
            panel.append(this.createErrorBox('Restart did not complete', this.restartError, job.logPath ?? undefined));
        }

        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-inline-actions');
        if (this.restartError) {
            const retry = this.createActionButton('', 'primary', 'arkcode-about-retry');
            retry.disabled = busy || !installed;
            retry.textContent = this.busyAction === 'restart' ? 'Restarting…' : 'Try again';
            retry.addEventListener('click', () => void this.confirmRestart());
            actions.append(retry);
        } else {
            const restart = this.createActionButton('', 'primary', 'arkcode-about-restart');
            restart.disabled = busy || !installed;
            if (this.busyAction === 'restart') {
                const spinner = document.createElement('span');
                spinner.classList.add('arkcode-about-spinner');
                spinner.setAttribute('aria-hidden', 'true');
                const label = document.createElement('span');
                label.textContent = 'Restarting…';
                restart.append(spinner, label);
            } else {
                restart.textContent = 'Restart to Update';
            }
            restart.addEventListener('click', () => this.requestConfirm('restart'));
            actions.append(restart);
        }
        const cancel = this.createActionButton('', 'secondary', 'arkcode-about-cancel');
        cancel.disabled = busy;
        cancel.textContent = this.busyAction === 'cancel' ? 'Cancelling…' : 'Cancel update';
        cancel.addEventListener('click', () => void this.runCancel());
        actions.append(cancel);
        panel.append(actions);
        return panel;
    }

    protected buildFailurePanel(job: IdeUpdateJob): HTMLElement {
        const box = document.createElement('div');
        box.classList.add('arkcode-about-error-box', 'arkcode-about-failure-card');
        box.setAttribute('role', 'alert');
        const title = document.createElement('strong');
        title.classList.add('arkcode-about-error-title');
        title.textContent = job.action === 'rollback' ? 'Roll back failed' : 'Update failed';
        box.append(title);
        if (job.status === 'rolled-back') {
            const note = document.createElement('span');
            note.classList.add('arkcode-about-note');
            note.textContent = 'The previous version stays in service.';
            box.append(note);
        }
        const step = document.createElement('span');
        step.classList.add('arkcode-about-error-text');
        step.textContent = `Failed step: ${failedStepLabel(job)}`;
        box.append(step);
        const errorText = job.error || job.message;
        if (errorText) {
            const error = document.createElement('span');
            error.classList.add('arkcode-about-error-text');
            error.textContent = errorText;
            box.append(error);
        }
        if (job.logPath) {
            box.append(this.createLogLine(job.logPath));
        }
        const actions = document.createElement('div');
        actions.classList.add('arkcode-about-inline-actions');
        const retry = this.createActionButton('', 'primary', 'arkcode-about-retry');
        retry.disabled = this.busyAction !== null || !this.isInstalled();
        retry.textContent = this.busyAction === 'update' || this.busyAction === 'rollback' ? 'Starting…' : 'Try again';
        retry.addEventListener('click', () => {
            if (job.action === 'rollback') {
                void this.runRollback();
            } else {
                void this.runUpdate(job.targetVersion ?? this.currentCandidate()?.version);
            }
        });
        actions.append(retry);
        box.append(actions);
        return box;
    }

    protected createLogLine(logPath: string): HTMLElement {
        const line = document.createElement('div');
        line.classList.add('arkcode-about-log-line');
        const label = document.createElement('span');
        label.textContent = 'Log ';
        const code = document.createElement('code');
        code.classList.add('arkcode-about-path');
        code.textContent = logPath;
        line.title = logPath;
        line.append(label, code);
        return line;
    }

    protected createLoading(text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add('arkcode-about-loading');
        const spinner = document.createElement('span');
        spinner.classList.add('arkcode-about-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = text;
        node.append(spinner, label);
        return node;
    }

    protected createInlineMessage(kind: 'success' | 'warning', icon: string, title: string, text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add('arkcode-about-inline-message', kind);
        node.setAttribute('role', 'status');
        const iconNode = document.createElement('span');
        iconNode.classList.add('arkcode-about-inline-icon');
        iconNode.setAttribute('aria-hidden', 'true');
        iconNode.textContent = icon;
        const body = document.createElement('div');
        const titleNode = document.createElement('strong');
        titleNode.textContent = title;
        const textNode = document.createElement('span');
        textNode.classList.add('arkcode-about-note');
        textNode.textContent = text;
        body.append(titleNode, textNode);
        node.append(iconNode, body);
        return node;
    }

    protected createErrorBox(title: string, text: string, logPath?: string): HTMLElement {
        const box = document.createElement('div');
        box.classList.add('arkcode-about-error-box');
        box.setAttribute('role', 'alert');
        const titleNode = document.createElement('strong');
        titleNode.classList.add('arkcode-about-error-title');
        titleNode.textContent = title;
        const textNode = document.createElement('span');
        textNode.classList.add('arkcode-about-error-text');
        textNode.textContent = text;
        box.append(titleNode, textNode);
        if (logPath) {
            box.append(this.createLogLine(logPath));
        }
        return box;
    }

    protected createProgress(received: number, total: number): HTMLElement {
        const container = document.createElement('div');
        container.classList.add('arkcode-about-progress');
        const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
        if (percent === null) {
            container.classList.add('indeterminate');
        }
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
        label.textContent = total > 0
            ? `${formatMegabytes(received)} / ${formatMegabytes(total)} · ${percent}%`
            : `${formatMegabytes(received)} · downloading`;
        container.append(track, label);
        return container;
    }

    protected renderDetails(): void {
        const state = this.state;
        const rows: DetailRow[] = [];
        if (!state) {
            rows.push({ label: 'State', value: 'Reading installation state…' });
        } else {
            const version = state.version || this.fallbackVersion;
            if (version) {
                rows.push({ label: 'Version', value: version });
            }
            const origin = state.origin === 'installed' ? 'installed' : 'source';
            rows.push({ label: 'Origin', value: origin === 'installed' ? 'Installed release' : 'Source build' });
            if (state.channel) {
                rows.push({ label: 'Channel', value: state.channel });
            }
            if (origin === 'installed' && state.installPrefix) {
                rows.push({ label: 'Installed prefix', value: state.installPrefix, isPath: true });
            }
            if (state.releasePath) {
                rows.push({ label: origin === 'installed' ? 'Release path' : 'Source path', value: state.releasePath, isPath: true });
            }
            if (state.ide?.previous) {
                rows.push({ label: 'Previous release path', value: state.ide.previous, isPath: true });
            }
        }
        const key = JSON.stringify(rows);
        if (key === this.detailsKey) {
            return;
        }
        this.detailsKey = key;
        const body = this.detailsBody;
        body.replaceChildren();
        for (const row of rows) {
            body.append(this.createDetailRow(row));
        }
    }

    protected createDetailRow(row: DetailRow): HTMLElement {
        const element = document.createElement('div');
        element.classList.add('arkcode-about-detail-row');
        const label = document.createElement('span');
        label.classList.add('arkcode-about-detail-label');
        label.textContent = row.label;
        const value = document.createElement('div');
        value.classList.add('arkcode-about-detail-value');
        if (row.isPath) {
            const code = document.createElement('code');
            code.classList.add('arkcode-about-path');
            code.textContent = row.value;
            value.append(code);
        } else {
            value.textContent = row.value;
        }
        element.append(label, value);
        return element;
    }

    protected createNote(text: string): HTMLElement {
        const node = document.createElement('div');
        node.classList.add('arkcode-about-note');
        node.textContent = text;
        return node;
    }

    protected formatTimestamp(value: string): string {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
    }

    protected describeError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
