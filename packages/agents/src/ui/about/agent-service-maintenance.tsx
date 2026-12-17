import * as React from 'react';
import type {
    ComponentCandidateResponse,
    ComponentJob,
    ComponentJobPhase,
    ComponentJobStep
} from '../../common/agents-types';
import { useAgentsClientState, type AgentsClientStore } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { errorText } from '../settings/sections';

/** Statuses that end a job; `ready` is not one of them, because its restart is still pending. */
const JOB_TERMINAL_STATUSES: ReadonlySet<ComponentJob['status']> = new Set(['succeeded', 'rolled-back', 'failed', 'cancelled']);

/** Statuses that block every action; a `ready` job blocks them until its restart is decided. */
const JOB_BLOCKING_STATUSES: ReadonlySet<ComponentJob['status']> = new Set(['queued', 'running', 'ready']);

/** Seconds between the confirmed restart and the request the countdown submits. */
const RESTART_COUNTDOWN_SECONDS = 5;
const RESTART_POLL_INTERVAL_MS = 1_000;
/** Time the service has to answer `/api/health` with the target version after a restart. */
const RESTART_HEALTH_TIMEOUT_MS = 90_000;
/** Consecutive answers with the previous version that mark a restart request as declined. */
const RESTART_DECLINED_ANSWERS = 2;
const MEGABYTE = 1024 * 1024;
const INSTALLED_DESCRIPTION = 'Runs from a packaged release installed on this computer.';
const SOURCE_DESCRIPTION = 'Runs from local source files. Source changes or removal cannot affect an installed release.';

/** Phases in the order the updater records them; a job without `steps` falls back to this order. */
const PHASE_ORDER: readonly ComponentJobPhase[] = [
    'resolving', 'downloading', 'verifying', 'staging', 'validating', 'switching', 'health-check', 'committed', 'ready'
];

/** The five rows of the step table and the updater phases each row covers. */
const STEP_DEFINITIONS: ReadonlyArray<{ id: string; label: string; phases: readonly ComponentJobPhase[] }> = [
    { id: 'check', label: 'Check', phases: ['resolving'] },
    { id: 'download', label: 'Download', phases: ['downloading'] },
    { id: 'verify', label: 'Verify', phases: ['verifying', 'validating'] },
    { id: 'install', label: 'Install', phases: ['staging'] },
    { id: 'restart', label: 'Restart', phases: ['switching', 'health-check'] }
];

type StepState = 'pending' | 'active' | 'done' | 'failed';
type RestartPhase = 'idle' | 'counting' | 'restarting' | 'restarted' | 'failed';
type ChipTone = 'active' | 'success' | 'warning' | 'error' | 'muted';

const STEP_STATE_LABELS: Record<StepState, string> = {
    pending: 'Pending',
    active: 'Running',
    done: 'Done',
    failed: 'Failed'
};

interface StepView {
    id: string;
    label: string;
    state: StepState;
    startedAt?: string;
    finishedAt?: string;
    message?: string;
}

function isServiceJob(job: ComponentJob): boolean {
    return job.component === 'agent-service' && !job.jobId.endsWith('-ide');
}

function jobActive(job: ComponentJob): boolean {
    return !JOB_TERMINAL_STATUSES.has(job.status) && job.status !== 'ready';
}

function jobBlocking(job: ComponentJob | undefined): boolean {
    return Boolean(job && JOB_BLOCKING_STATUSES.has(job.status));
}

function formatTimestamp(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatClock(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
        ? value
        : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

function formatServiceApi(values: number[] | undefined): string {
    return values && values.length > 0 ? values.join(', ') : 'unknown';
}

function versionFromPath(value: string): string {
    const trimmed = value.replace(/[\\/]+$/, '');
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : value;
}

function bundledWebPath(current: string): string {
    return `${current.replace(/[\\/]+$/, '')}/dist/agents-web`;
}

function isUpToDateReason(reason: string): boolean {
    const normalized = reason.replace(/\s+/g, ' ').trim();
    return /^No\b.*\brelease newer than/i.test(normalized)
        || /up to date/i.test(normalized)
        || /no newer release/i.test(normalized)
        || /^the release feed lists no .+ versions\.?$/i.test(normalized);
}

function elapsedText(job: ComponentJob, now: number): string {
    const startedAt = Date.parse(job.startedAt);
    if (!Number.isFinite(startedAt)) {
        return '';
    }
    const finishedAt = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
    const end = Number.isFinite(finishedAt) ? finishedAt : now;
    const label = Number.isFinite(finishedAt) ? 'Duration' : 'Elapsed';
    return `${label} ${formatDuration(end - startedAt)}`;
}

function jobTitle(job: ComponentJob): string {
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

function jobChip(job: ComponentJob): { tone: ChipTone; label: string } {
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

/**
 * State of one row. A row with recorded steps is `done` when every entry finished and `active` while one
 * is open; without steps the job phase decides, in the order the updater walks the phases.
 */
function stepState(job: ComponentJob, phases: readonly ComponentJobPhase[], entries: ComponentJobStep[]): StepState {
    const failedJob = job.status === 'failed' || job.status === 'rolled-back';
    const failingRow = phases.includes(job.phase);
    if (entries.length > 0) {
        if (failedJob && failingRow && entries.some(entry => !entry.finishedAt)) {
            return 'failed';
        }
        return entries.every(entry => entry.finishedAt) ? 'done' : 'active';
    }
    const phaseIndex = PHASE_ORDER.indexOf(job.phase);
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
    if (job.status === 'succeeded' || job.status === 'ready') {
        return 'done';
    }
    return job.status === 'cancelled' ? 'pending' : 'active';
}

/** Rows come from `job.steps` when the updater recorded per-phase times, and from `job.phase` otherwise. */
function buildSteps(job: ComponentJob): StepView[] {
    const recorded = job.steps ?? [];
    return STEP_DEFINITIONS.map(definition => {
        const entries = recorded.filter(entry => definition.phases.includes(entry.phase));
        const starts = entries.map(entry => entry.startedAt).filter(Boolean).sort();
        const finishedAll = entries.length > 0 && entries.every(entry => entry.finishedAt);
        const finishes = entries.map(entry => entry.finishedAt as string).sort();
        const messages = entries.map(entry => entry.message).filter(Boolean);
        return {
            id: definition.id,
            label: definition.label,
            state: stepState(job, definition.phases, entries),
            startedAt: starts[0],
            finishedAt: finishedAll ? finishes[finishes.length - 1] : undefined,
            message: messages.length > 0 ? messages.join(' · ') : undefined
        };
    });
}

/** Label of the row the updater stopped in, used by the failure panel. */
function failedStepLabel(job: ComponentJob): string {
    const definition = STEP_DEFINITIONS.find(item => item.phases.includes(job.phase));
    if (definition) {
        return definition.label;
    }
    const recorded = job.steps ?? [];
    const lastStarted = [...recorded].reverse().find(entry => !entry.finishedAt) ?? [...recorded].reverse()[0];
    const stepDefinition = lastStarted ? STEP_DEFINITIONS.find(item => item.phases.includes(lastStarted.phase)) : undefined;
    return stepDefinition?.label ?? 'Unknown step';
}

function StepTimes(props: { row: StepView }): React.ReactElement | null {
    const row = props.row;
    let text = '';
    if (row.startedAt && row.finishedAt) {
        text = `${formatClock(row.startedAt)} – ${formatClock(row.finishedAt)}`;
    } else if (row.startedAt) {
        text = `Started ${formatClock(row.startedAt)}`;
    }
    return text ? <span className="arkcode-about-step-times">{text}</span> : null;
}

function DetailRow(props: { label: string; value: React.ReactNode }): React.ReactElement {
    return <div className="arkcode-about-detail-row">
        <span className="arkcode-about-detail-label">{props.label}</span>
        <div className="arkcode-about-detail-value">{props.value}</div>
    </div>;
}

/**
 * Maintenance of the agent service release shown in the `Agent Service` tab of the About dialog.
 * The service and the web UI it serves ship as one release: an update installs while the service
 * keeps running, and the restart waits for the confirmation of the user. IDE updates stay with the
 * `Ark Code` tab of the same dialog.
 */
export function AgentServiceMaintenancePanel(props: { client: AgentsClientStore }): React.ReactElement {
    const client = props.client;
    const clientState = useAgentsClientState(client);
    const components = clientState.components;
    const followed = clientState.componentJob;
    const [busy, setBusy] = React.useState<'' | 'check' | 'update' | 'rollback' | 'cancel'>('');
    const [refreshing, setRefreshing] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [candidate, setCandidate] = React.useState<ComponentCandidateResponse>();
    const [candidateLoading, setCandidateLoading] = React.useState(false);
    const [includePrerelease, setIncludePrerelease] = React.useState(true);
    const [acknowledged, setAcknowledged] = React.useState(false);
    const [readyDismissed, setReadyDismissed] = React.useState(false);
    const [pendingRollbackConfirm, setPendingRollbackConfirm] = React.useState(false);
    const [restartPhase, setRestartPhase] = React.useState<RestartPhase>('idle');
    const [restartCountdown, setRestartCountdown] = React.useState(0);
    const [restartError, setRestartError] = React.useState('');
    const [restartedVersion, setRestartedVersion] = React.useState('');
    const [now, setNow] = React.useState(() => Date.now());
    /** Guards the single restart request the countdown submits. */
    const restartSubmitted = React.useRef(false);
    /** Message of the failed restart request; the health poll decides whether the restart declined. */
    const restartRequestError = React.useRef<string | undefined>(undefined);
    /** Number of health answers that still report the version before the restart. */
    const restartOldAnswers = React.useRef(0);
    /** True once the service failed to answer after the restart request. */
    const restartSawDown = React.useRef(false);

    const refresh = React.useCallback((): void => {
        setRefreshing(true);
        setError(undefined);
        void client.loadComponents()
            .catch(reason => setError(errorText(reason)))
            .finally(() => setRefreshing(false));
    }, [client]);

    // The backend pumps the component change pump while this tab is mounted.
    React.useEffect(() => {
        refresh();
        void client.watchComponents(true).catch(reason => setError(errorText(reason)));
        return () => {
            void client.watchComponents(false).catch(() => undefined);
        };
    }, [client, refresh]);

    const jobs = React.useMemo(
        () => (components?.jobs ?? []).filter(isServiceJob),
        [components?.jobs]
    );
    const visibleJob = React.useMemo(() => {
        const tracked = followed && isServiceJob(followed)
            ? jobs.find(job => job.jobId === followed.jobId) ?? followed
            : undefined;
        if (tracked && (jobActive(tracked) || tracked.status === 'ready')) {
            return tracked;
        }
        return jobs[0] ?? tracked;
    }, [followed, jobs]);
    const visibleJobId = visibleJob?.jobId;
    const visibleJobTarget = visibleJob?.targetVersion;

    // The ready block belongs to one job, so the acknowledgement, the dismissed prompt and the restart state reset when the job changes.
    React.useEffect(() => {
        restartSubmitted.current = false;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        setRestartPhase('idle');
        setRestartCountdown(0);
        setRestartError('');
        setRestartedVersion('');
        setAcknowledged(false);
        setReadyDismissed(false);
    }, [visibleJobId]);

    // A live elapsed label updates every second while the job has no finished time.
    const tickingJobId = visibleJob && !visibleJob.finishedAt ? visibleJob.jobId : undefined;
    React.useEffect(() => {
        if (!tickingJobId) {
            return;
        }
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1_000);
        return () => window.clearInterval(timer);
    }, [tickingJobId]);

    // The countdown runs in the page, so closing the tab cancels the restart instead of running it without the user.
    React.useEffect(() => {
        if (restartPhase !== 'counting') {
            return;
        }
        if (restartCountdown > 0) {
            const timer = window.setTimeout(() => setRestartCountdown(current => current - 1), 1_000);
            return () => window.clearTimeout(timer);
        }
        if (restartSubmitted.current) {
            return;
        }
        restartSubmitted.current = true;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        if (!visibleJobId) {
            restartSubmitted.current = false;
            setRestartPhase('failed');
            setRestartError('The job has no id, so the restart was not submitted.');
            return;
        }
        setRestartPhase('restarting');
        void client.restartComponent(visibleJobId).catch(reason => {
            // The service ends shortly after it answers, so a dropped connection is not a decline. The health
            // poll below decides: a service that keeps answering the previous version declined the restart.
            restartRequestError.current = errorText(reason);
        });
    }, [client, restartPhase, restartCountdown, visibleJobId]);

    // Polls the health of the service until it reports the target version, then re-reads the component view.
    React.useEffect(() => {
        if (restartPhase !== 'restarting') {
            return;
        }
        const deadline = Date.now() + RESTART_HEALTH_TIMEOUT_MS;
        let disposed = false;
        let done = false;
        let timer: number | undefined;
        const schedule = (): void => {
            timer = window.setTimeout(() => {
                void client.readServiceHealth().then(health => {
                    if (disposed) {
                        return;
                    }
                    const connected = health.phase === 'connected';
                    if (!connected) {
                        restartSawDown.current = true;
                    }
                    const matches = connected && health.version.length > 0
                        && (!visibleJobTarget ? restartSawDown.current : health.version === visibleJobTarget);
                    if (matches) {
                        done = true;
                        setRestartedVersion(health.version);
                        setRestartPhase('restarted');
                        void client.loadComponents().catch(() => undefined);
                        return;
                    }
                    if (connected && visibleJobTarget && health.version !== visibleJobTarget && restartRequestError.current) {
                        // The service answered the previous version after the request failed, so it declined the restart.
                        restartOldAnswers.current += 1;
                        if (restartOldAnswers.current >= RESTART_DECLINED_ANSWERS) {
                            done = true;
                            setRestartPhase('failed');
                            setRestartError(restartRequestError.current);
                            return;
                        }
                    }
                    if (Date.now() >= deadline) {
                        done = true;
                        setRestartPhase('failed');
                        setRestartError(restartRequestError.current
                            ?? `The service did not report version ${visibleJobTarget || 'the new release'} within ${RESTART_HEALTH_TIMEOUT_MS / 1000} seconds.`);
                        return;
                    }
                    schedule();
                }).catch(() => {
                    // The service is between processes; the next poll reads it again.
                    if (disposed || done) {
                        return;
                    }
                    if (Date.now() >= deadline) {
                        done = true;
                        setRestartPhase('failed');
                        setRestartError(restartRequestError.current
                            ?? `The service did not answer the health poll within ${RESTART_HEALTH_TIMEOUT_MS / 1000} seconds.`);
                        return;
                    }
                    schedule();
                });
            }, RESTART_POLL_INTERVAL_MS);
        };
        schedule();
        return () => {
            disposed = true;
            if (timer !== undefined) {
                window.clearTimeout(timer);
            }
        };
    }, [client, restartPhase, visibleJobTarget]);

    const resetRestartState = (): void => {
        restartSubmitted.current = false;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        setRestartPhase('idle');
        setRestartCountdown(0);
        setRestartError('');
        setRestartedVersion('');
        setAcknowledged(false);
        setReadyDismissed(false);
    };

    const origin = components?.origin ?? components?.service.origin ?? (components?.installed ? 'installed' : 'source');
    const originInstalled = origin === 'installed';
    const installed = originInstalled;
    const serviceApi = components?.service.serviceApi;
    const clients = components?.clients ?? [];
    const previousPath = components?.service.previous ?? null;
    const previousVersion = previousPath ? versionFromPath(previousPath) : undefined;
    const blocking = jobBlocking(visibleJob) || restartPhase === 'restarting';
    const steps = React.useMemo(() => visibleJob ? buildSteps(visibleJob) : [], [visibleJob]);
    const failureJob = visibleJob && (visibleJob.status === 'failed' || visibleJob.status === 'rolled-back') ? visibleJob : undefined;
    const readyJob = visibleJob && (visibleJob.status === 'ready' || visibleJob.restartRequired === true || restartPhase === 'restarted') && !failureJob ? visibleJob : undefined;
    const waitVersion = visibleJobTarget || 'the new release';
    const release = candidate?.candidate ?? null;
    const candidateCurrent = candidate?.current ?? components?.service.version ?? '';
    const candidateNewer = Boolean(release && release.version !== candidateCurrent);
    const failureText = failureJob?.error || failureJob?.message;

    const checkForUpdates = (): void => {
        if (busy !== '' || candidateLoading || !installed) {
            return;
        }
        setBusy('check');
        setCandidateLoading(true);
        setError(undefined);
        setPendingRollbackConfirm(false);
        void client.loadComponentCandidate(true, includePrerelease).then(
            result => {
                if (!result.candidate && result.reason && !isUpToDateReason(result.reason)) {
                    setCandidate(undefined);
                    setError(result.reason);
                    return;
                }
                setCandidate(result);
            },
            reason => {
                setCandidate(undefined);
                setError(errorText(reason));
            }
        ).finally(() => {
            setBusy('');
            setCandidateLoading(false);
        });
    };

    const runAction = (action: ComponentJob['action'], version?: string): void => {
        if (busy !== '') {
            return;
        }
        if (!installed) {
            setError('Updates require an installed release.');
            return;
        }
        if (blocking) {
            setError('Another update is already in progress. Wait for it to finish or cancel the staged update before starting another.');
            return;
        }
        setBusy(action);
        setError(undefined);
        setCandidate(undefined);
        setPendingRollbackConfirm(false);
        resetRestartState();
        const target = action === 'update' ? version : undefined;
        void client.updateComponent('agent-service', action, target, includePrerelease).then(
            () => {
                // The store publishes the started job and the tab renders its progress card.
            },
            reason => setError(errorText(reason))
        ).finally(() => setBusy(''));
    };

    const cancelJob = (job: ComponentJob): void => {
        if (busy !== '' || job.status !== 'ready') {
            return;
        }
        setBusy('cancel');
        setError(undefined);
        void client.cancelComponent(job.jobId).then(
            () => {
                resetRestartState();
            },
            reason => setError(errorText(reason))
        ).finally(() => setBusy(''));
    };

    const startRestartCountdown = (): void => {
        if (busy !== '' || restartPhase === 'counting' || restartPhase === 'restarting' || restartPhase === 'restarted') {
            return;
        }
        restartSubmitted.current = false;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        setRestartError('');
        setRestartCountdown(RESTART_COUNTDOWN_SECONDS);
        setRestartPhase('counting');
    };

    const cancelRestartCountdown = (): void => {
        if (restartPhase !== 'counting') {
            return;
        }
        restartSubmitted.current = false;
        setRestartCountdown(0);
        setRestartPhase('idle');
    };

    const progress = visibleJob?.progress;
    const received = progress?.receivedBytes ?? 0;
    const total = progress?.totalBytes ?? 0;
    const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
    const showProgress = Boolean(visibleJob && (received > 0 || total > 0));
    const chip = visibleJob ? jobChip(visibleJob) : undefined;
    const elapsed = visibleJob ? elapsedText(visibleJob, now) : '';
    const statusLabel = components ? 'Running' : error ? 'Unavailable' : 'Connecting';
    const statusClass = components ? 'running' : error ? 'error' : 'idle';

    return <>
        <section className="arkcode-about-card arkcode-about-hero">
            <div className="arkcode-about-hero-main">
                <div className="arkcode-about-hero-top">
                    <h2 className="arkcode-about-title">Agent Service</h2>
                    <span className={`arkcode-about-badge ${components ? (originInstalled ? 'origin-installed' : 'origin-source') : 'origin-pending'}`}>
                        {components ? (originInstalled ? 'Installed release' : 'Source build') : 'Checking…'}
                    </span>
                    <span className={`arkcode-about-status-chip ${statusClass}`}>{statusLabel}</span>
                </div>
                <div className="arkcode-about-version">{components ? `Version ${components.service.version}` : 'Reading version…'}</div>
                <p className="arkcode-about-hero-description">
                    {components ? (originInstalled ? INSTALLED_DESCRIPTION : SOURCE_DESCRIPTION) : 'Reading service state…'}
                </p>
            </div>
            <div className="arkcode-about-hero-actions">
                <button type="button" className="arkcode-about-button ghost arkcode-about-refresh" disabled={refreshing} onClick={refresh}>
                    <AgentsIcon name="refresh" size={14} className={refreshing ? 'arkcode-about-spin-icon' : undefined} />
                    <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
                </button>
            </div>
        </section>

        <section className="arkcode-about-card arkcode-about-updates">
            <div className="arkcode-about-card-head">
                <h3 className="arkcode-about-card-title">Updates</h3>
                <p className="arkcode-about-card-description">Check the release feed for a newer Agent Service release. The Agent Service release includes the Web UI.</p>
            </div>
            {!components && !error && <div className="arkcode-about-loading">
                <span className="arkcode-about-spinner" aria-hidden="true" />
                <span>Loading service versions…</span>
            </div>}
            {components && <>
                {!installed && <p className="arkcode-about-source-note">Updates require an installed release. This service runs from local source files.</p>}
                <div className="arkcode-about-controls">
                    <button type="button" className="arkcode-about-button secondary arkcode-about-check" disabled={busy !== '' || blocking || !installed} onClick={checkForUpdates}>
                        {candidateLoading
                            ? <span className="arkcode-about-spinner" aria-hidden="true" />
                            : <AgentsIcon name="refresh" size={14} />}
                        <span>{candidateLoading ? 'Checking…' : 'Check for updates'}</span>
                    </button>
                    <label className={`arkcode-about-checkbox ${busy !== '' || !installed ? 'disabled' : ''}`}>
                        <input
                            type="checkbox"
                            checked={includePrerelease}
                            disabled={busy !== '' || !installed}
                            onChange={event => {
                                setIncludePrerelease(event.target.checked);
                                setCandidate(undefined);
                                setError(undefined);
                            }}
                        />
                        <span>Include pre-releases</span>
                    </label>
                </div>
                {error && <div className="arkcode-about-error-box" role="alert">
                    <strong className="arkcode-about-error-title">Request failed</strong>
                    <span className="arkcode-about-error-text">{error}</span>
                </div>}
                <div className="arkcode-about-feedback">
                    {candidateLoading && <div className="arkcode-about-loading">
                        <span className="arkcode-about-spinner" aria-hidden="true" />
                        <span>Checking the release feed…</span>
                    </div>}
                    {!candidateLoading && candidate && release && candidateNewer && <div className="arkcode-about-candidate">
                        <div className="arkcode-about-candidate-head">
                            <strong className="arkcode-about-candidate-title">{`Version ${release.version} available`}</strong>
                            {!release.compatible && <span className="arkcode-about-badge badge-error">Incompatible</span>}
                        </div>
                        <div className="arkcode-about-candidate-meta">
                            <span>{release.size === null ? 'unknown size' : formatMegabytes(release.size)}</span>
                            <span>{release.source}</span>
                            <code className="arkcode-about-path">{release.archive}</code>
                        </div>
                        {!release.compatible && <div className="arkcode-about-warning-box">This release is not compatible with the running service. Updating is disabled until a compatible release is available.</div>}
                        <div className="arkcode-about-inline-actions">
                            <button
                                type="button"
                                className="arkcode-about-button primary arkcode-about-update"
                                disabled={busy !== '' || !installed || !release.compatible}
                                onClick={() => runAction('update', release.version)}
                            >
                                {busy === 'update'
                                    ? <><span className="arkcode-about-spinner" aria-hidden="true" /><span>Starting…</span></>
                                    : <span>Update</span>}
                            </button>
                        </div>
                    </div>}
                    {!candidateLoading && candidate && !candidateNewer && <div className="arkcode-about-inline-message success" role="status">
                        <span className="arkcode-about-inline-icon" aria-hidden="true"><AgentsIcon name="check" size={14} /></span>
                        <div>
                            <strong>Up to date</strong>
                            <span className="arkcode-about-note">
                                {`Version ${candidateCurrent} is the newest release. Checked ${formatTimestamp(candidate.checkedAt)}.${candidate.reason ? ` ${candidate.reason}` : ''}`}
                            </span>
                        </div>
                    </div>}
                </div>
                {installed && previousVersion && <div className="arkcode-about-card-footer">
                    {pendingRollbackConfirm
                        ? <div className="arkcode-about-confirm-panel">
                            <p className="arkcode-about-confirm-text">{`Roll back Agent Service to Version ${previousVersion}? Restarting Agent Service ends running sessions and terminals.`}</p>
                            <div className="arkcode-about-confirm-actions">
                                <button
                                    type="button"
                                    className="arkcode-about-button primary danger arkcode-about-confirm-rollback"
                                    disabled={busy !== ''}
                                    onClick={() => runAction('rollback')}
                                >{busy === 'rollback' ? 'Starting…' : 'Roll back'}</button>
                                <button type="button" className="arkcode-about-button secondary arkcode-about-confirm-cancel" onClick={() => setPendingRollbackConfirm(false)}>Cancel</button>
                            </div>
                        </div>
                        : <div className="arkcode-about-footer-row">
                            <span className="arkcode-about-muted">{`Previous release ${previousVersion}`}</span>
                            <button
                                type="button"
                                className="arkcode-about-button secondary danger arkcode-about-rollback"
                                disabled={busy !== ''}
                                onClick={() => {
                                    if (busy !== '') {
                                        return;
                                    }
                                    setPendingRollbackConfirm(true);
                                    setError(undefined);
                                }}
                            >{`Roll back to ${previousVersion}`}</button>
                        </div>}
                </div>}
            </>}
        </section>

        {visibleJob && <section className="arkcode-about-card arkcode-about-job-card">
            <div className="arkcode-about-job-head">
                <div className="arkcode-about-job-head-main">
                    <h3 className="arkcode-about-card-title">{jobTitle(visibleJob)}</h3>
                    {chip && <span className={`arkcode-about-chip ${chip.tone}`}>{chip.label}</span>}
                </div>
                <div className="arkcode-about-job-meta">
                    {visibleJob.targetVersion && <span>{`Target ${visibleJob.targetVersion}`}</span>}
                    {elapsed && <span>{elapsed}</span>}
                </div>
            </div>
            {visibleJob.message && <p className="arkcode-about-job-message">{visibleJob.message}</p>}
            {showProgress && <div className={`arkcode-about-progress ${percent === null ? 'indeterminate' : ''}`}>
                <div className="arkcode-about-progress-track">
                    <span className="arkcode-about-progress-fill" style={percent === null ? undefined : { width: `${percent}%` }} />
                </div>
                <span className="arkcode-about-progress-text">
                    {total > 0
                        ? `${formatMegabytes(received)} / ${formatMegabytes(total)} · ${percent}%`
                        : `${formatMegabytes(received)} · downloading`}
                </span>
            </div>}
            <ol className="arkcode-about-steps">
                {steps.map(row => <li className={`arkcode-about-step ${row.state}`} key={row.id}>
                    <span className="arkcode-about-step-icon" aria-hidden="true" />
                    <div className="arkcode-about-step-body">
                        <div className="arkcode-about-step-line">
                            <span className="arkcode-about-step-label">{row.label}</span>
                            <StepTimes row={row} />
                        </div>
                        {row.message && <span className="arkcode-about-step-message">{row.message}</span>}
                    </div>
                    <span className="arkcode-about-sr-only">{STEP_STATE_LABELS[row.state]}</span>
                </li>)}
            </ol>
            {visibleJob.logPath && !failureJob && <div className="arkcode-about-log-line">
                Log <code className="arkcode-about-path">{visibleJob.logPath}</code>
            </div>}
            {readyJob && (readyDismissed
                ? <div className="arkcode-about-ready-panel">
                    <strong className="arkcode-about-ready-title">{`Version ${readyJob.targetVersion || 'the new release'} is ready`}</strong>
                    <p className="arkcode-about-note">The running service still serves the previous version.</p>
                    <div className="arkcode-about-inline-actions">
                        <button type="button" className="arkcode-about-button secondary" onClick={() => setReadyDismissed(false)}>Review restart</button>
                    </div>
                </div>
                : <div className="arkcode-about-ready-panel">
                    <strong className="arkcode-about-ready-title">{`Version ${readyJob.targetVersion || 'the new release'} is ready`}</strong>
                    <p className="arkcode-about-ready-warning">Restarting Agent Service ends running sessions and terminals.</p>
                    <label className="arkcode-about-ack">
                        <input
                            type="checkbox"
                            checked={acknowledged}
                            disabled={restartPhase === 'counting' || restartPhase === 'restarting' || restartPhase === 'restarted'}
                            onChange={event => setAcknowledged(event.target.checked)}
                        />
                        <span>I understand that restarting ends running sessions and terminals.</span>
                    </label>
                    {restartPhase === 'failed' && <div className="arkcode-about-error-box" role="alert">
                        <strong className="arkcode-about-error-title">Restart did not complete</strong>
                        <span className="arkcode-about-error-text">{restartError}</span>
                        {readyJob.logPath && <div className="arkcode-about-log-line">
                            Log <code className="arkcode-about-path">{readyJob.logPath}</code>
                        </div>}
                    </div>}
                    <div className="arkcode-about-inline-actions">
                        {restartPhase === 'counting' ? <>
                            <button type="button" className="arkcode-about-button primary" disabled>{`Restarting in ${restartCountdown} s`}</button>
                            <button type="button" className="arkcode-about-button secondary arkcode-about-confirm-cancel" onClick={cancelRestartCountdown}>Cancel countdown</button>
                        </> : restartPhase === 'restarting' ? (
                            <span className="arkcode-about-loading">
                                <span className="arkcode-about-spinner" aria-hidden="true" />
                                <span>{`Waiting for version ${waitVersion} to become healthy…`}</span>
                            </span>
                        ) : restartPhase === 'restarted' ? (
                            <div className="arkcode-about-inline-message success" role="status">
                                <span className="arkcode-about-inline-icon" aria-hidden="true"><AgentsIcon name="check" size={14} /></span>
                                <div><span className="arkcode-about-ready-success">{`Version ${restartedVersion || waitVersion} is running. Reload to use the updated Web UI.`}</span></div>
                            </div>
                        ) : restartPhase === 'failed' ? <>
                            <button
                                type="button"
                                className="arkcode-about-button primary arkcode-about-retry"
                                disabled={busy !== '' || !installed}
                                onClick={startRestartCountdown}
                            >Try again</button>
                            <button
                                type="button"
                                className="arkcode-about-button secondary danger arkcode-about-cancel"
                                disabled={busy !== ''}
                                onClick={() => cancelJob(readyJob)}
                            >{busy === 'cancel' ? 'Cancelling…' : 'Cancel update'}</button>
                        </> : <>
                            <button type="button" className="arkcode-about-button secondary" disabled={busy !== ''} onClick={() => setReadyDismissed(true)}>Later</button>
                            <button
                                type="button"
                                className="arkcode-about-button primary arkcode-about-restart"
                                disabled={!acknowledged || busy !== ''}
                                onClick={startRestartCountdown}
                            >Restart now</button>
                            <button
                                type="button"
                                className="arkcode-about-button secondary danger arkcode-about-cancel"
                                disabled={busy !== ''}
                                onClick={() => cancelJob(readyJob)}
                            >{busy === 'cancel' ? 'Cancelling…' : 'Cancel update'}</button>
                        </>}
                    </div>
                </div>)}
            {failureJob && <div className="arkcode-about-error-box arkcode-about-failure-card" role="alert">
                <strong className="arkcode-about-error-title">{failureJob.action === 'rollback' ? 'Roll back failed' : 'Update failed'}</strong>
                {failureJob.status === 'rolled-back' && <span className="arkcode-about-note">The previous version stays in service.</span>}
                <span className="arkcode-about-error-text">{`Failed step: ${failedStepLabel(failureJob)}`}</span>
                {failureText && <span className="arkcode-about-error-text">{failureText}</span>}
                {failureJob.logPath && <div className="arkcode-about-log-line">
                    Log <code className="arkcode-about-path">{failureJob.logPath}</code>
                </div>}
                <div className="arkcode-about-inline-actions">
                    <button
                        type="button"
                        className="arkcode-about-button primary arkcode-about-retry"
                        disabled={busy !== '' || !installed}
                        onClick={() => runAction(
                            failureJob.action === 'rollback' ? 'rollback' : 'update',
                            failureJob.action === 'update' ? (candidate?.candidate?.version ?? failureJob.targetVersion) : undefined
                        )}
                    >{busy === 'update' || busy === 'rollback' ? 'Starting…' : 'Try again'}</button>
                </div>
            </div>}
        </section>}

        <details className="arkcode-about-details">
            <summary>
                <span className="arkcode-about-details-chevron" aria-hidden="true" />
                <span>Installation details</span>
            </summary>
            <div className="arkcode-about-details-body">
                {!components
                    ? <DetailRow label="State" value={error ?? 'Loading service versions…'} />
                    : <>
                        <DetailRow label="Version" value={components.service.version} />
                        <DetailRow label="Origin" value={originInstalled ? 'Installed release' : 'Source build'} />
                        <DetailRow label="Service API" value={String(components.service.serviceApi)} />
                        <DetailRow
                            label="Current release path"
                            value={originInstalled
                                ? (components.service.current
                                    ? <code className="arkcode-about-path">{components.service.current}</code>
                                    : <span className="arkcode-about-note">Release path unavailable.</span>)
                                : <span className="arkcode-about-note">Source build. This service runs from local source files.</span>}
                        />
                        {components.service.previous && <DetailRow
                            label="Previous release path"
                            value={<code className="arkcode-about-path">{components.service.previous}</code>}
                        />}
                        <DetailRow
                            label="Bundled Web UI"
                            value={originInstalled
                                ? <>
                                    <span>Included in the Agent Service release</span>
                                    {components.service.current && <code className="arkcode-about-path">{bundledWebPath(components.service.current)}</code>}
                                </>
                                : <span className="arkcode-about-note">Source build. The bundled Web UI path belongs to an installed release.</span>}
                        />
                        <DetailRow
                            label="Release feed"
                            value={components.feed.configured ? `${components.feed.source} (configured)` : 'Not configured'}
                        />
                        <DetailRow
                            label="Connected IDE clients"
                            value={clients.length === 0
                                ? <span className="arkcode-about-note">No IDE client reported in the last 60 seconds.</span>
                                : <>
                                    {clients.map(ideClient => {
                                        const compatible = serviceApi !== undefined && ideClient.requiresServiceApi.includes(serviceApi);
                                        return <div className="arkcode-about-client-row" key={ideClient.id}>
                                            <span className="arkcode-about-client-version">{ideClient.version}</span>
                                            <span className={`arkcode-about-badge ${compatible ? 'badge-success' : 'badge-error'}`}>
                                                {compatible ? 'Compatible' : 'Incompatible'}
                                            </span>
                                            <span className="arkcode-about-note">
                                                {`requires serviceApi ${formatServiceApi(ideClient.requiresServiceApi)} · last seen ${formatTimestamp(ideClient.lastSeen)}`}
                                            </span>
                                            <code className="arkcode-about-path">{ideClient.id}</code>
                                        </div>;
                                    })}
                                </>}
                        />
                        {visibleJob?.logPath && <DetailRow
                            label="Latest job log"
                            value={<code className="arkcode-about-path">{visibleJob.logPath}</code>}
                        />}
                    </>}
            </div>
        </details>
    </>;
}
