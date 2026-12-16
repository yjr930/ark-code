import * as React from 'react';
import type {
    ComponentCandidateResponse,
    ComponentJob,
    ComponentJobPhase,
    ComponentJobStep
} from '../../common/agents-types';
import { useAgentsClientState, type AgentsClientStore } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { SectionShell, ToggleRow, errorText } from '../settings/sections';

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

/** Phases in the order the updater records them; a job without `steps` falls back to this order. */
const PHASE_ORDER: readonly ComponentJobPhase[] = [
    'resolving', 'downloading', 'verifying', 'staging', 'validating', 'switching', 'health-check', 'committed', 'ready'
];

/** The five rows of the step table and the updater phases each row covers. */
const STEP_DEFINITIONS: ReadonlyArray<{ id: string; label: string; phases: readonly ComponentJobPhase[] }> = [
    { id: 'resolving', label: 'Check for updates', phases: ['resolving'] },
    { id: 'downloading', label: 'Download', phases: ['downloading'] },
    { id: 'verifying', label: 'Verify', phases: ['verifying', 'validating'] },
    { id: 'staging', label: 'Install', phases: ['staging'] },
    { id: 'switching', label: 'Restart', phases: ['switching', 'health-check'] }
];

type StepState = 'pending' | 'active' | 'done' | 'failed';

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

type RestartPhase = 'idle' | 'counting' | 'restarting' | 'restarted' | 'failed';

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
    return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString();
}

function formatMegabytes(bytes: number): string {
    return `${(bytes / MEGABYTE).toFixed(1)} MB`;
}

function formatServiceApi(values: number[] | undefined): string {
    return values && values.length > 0 ? values.join(', ') : 'unknown';
}

function jobTitle(job: ComponentJob): string {
    return `${job.action === 'rollback' ? 'Roll back' : 'Update'} · ${job.status}`;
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

/**
 * Maintenance of the agent service release shown in the `Agent Service` tab of the About dialog.
 * The service and the web bundle it serves ship as one release: an update installs while the service
 * keeps running, and the restart waits for the confirmation of the user. IDE updates stay with the
 * `Ark Code` tab of the same dialog.
 */
export function AgentServiceMaintenancePanel(props: { client: AgentsClientStore }): React.ReactElement {
    const client = props.client;
    const clientState = useAgentsClientState(client);
    const components = clientState.components;
    const followed = clientState.componentJob;
    const [follow, setFollow] = React.useState(true);
    const [busy, setBusy] = React.useState<'' | 'check' | 'update' | 'rollback' | 'cancel'>('');
    const [refreshing, setRefreshing] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();
    const [candidate, setCandidate] = React.useState<ComponentCandidateResponse>();
    const [candidateLoading, setCandidateLoading] = React.useState(false);
    const [acknowledged, setAcknowledged] = React.useState(false);
    const [readyDismissed, setReadyDismissed] = React.useState(false);
    const [restartPhase, setRestartPhase] = React.useState<RestartPhase>('idle');
    const [restartCountdown, setRestartCountdown] = React.useState(0);
    const [restartError, setRestartError] = React.useState('');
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

    React.useEffect(() => {
        refresh();
    }, [refresh]);

    // The backend pumps the component change pump while the follow mode is on and this tab is mounted.
    React.useEffect(() => {
        if (!follow) {
            return;
        }
        void client.watchComponents(true).catch(reason => setError(errorText(reason)));
        return () => {
            void client.watchComponents(false).catch(() => undefined);
        };
    }, [follow, client]);

    const jobs = components?.jobs ?? [];
    const visibleJob = React.useMemo(() => {
        const tracked = followed ? jobs.find(job => job.jobId === followed.jobId) ?? followed : undefined;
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
        setAcknowledged(false);
        setReadyDismissed(false);
    }, [visibleJobId]);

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
                        setRestartPhase('restarted');
                        setNotice(`The agent service now reports version ${health.version}. Reload the window to pick up the new Web bundle.`);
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

    const toggleFollow = (value: boolean): void => {
        setFollow(value);
        if (value) {
            refresh();
        }
    };

    const checkForUpdates = (): void => {
        setBusy('check');
        setCandidateLoading(true);
        setError(undefined);
        setNotice(undefined);
        void client.loadComponentCandidate(true).then(
            result => setCandidate(result),
            reason => {
                setCandidate(undefined);
                setError(errorText(reason));
            }
        ).finally(() => {
            setBusy('');
            setCandidateLoading(false);
        });
    };

    const resetRestartState = (): void => {
        restartSubmitted.current = false;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        setRestartPhase('idle');
        setRestartCountdown(0);
        setRestartError('');
        setAcknowledged(false);
        setReadyDismissed(false);
    };

    const runAction = (action: ComponentJob['action']): void => {
        setBusy(action);
        setError(undefined);
        setNotice(undefined);
        setCandidate(undefined);
        resetRestartState();
        void client.updateComponent('agent-service', action).then(
            job => setNotice(`${action === 'rollback' ? 'Roll back' : 'Update'} started in job ${job.jobId}. The job continues when this tab closes.`),
            reason => setError(errorText(reason))
        ).finally(() => setBusy(''));
    };

    const cancelJob = (job: ComponentJob): void => {
        setBusy('cancel');
        setError(undefined);
        setNotice(undefined);
        void client.cancelComponent(job.jobId).then(
            () => {
                resetRestartState();
                setNotice('Update cancelled. The installed version stays in service.');
            },
            reason => setError(errorText(reason))
        ).finally(() => setBusy(''));
    };

    const startRestartCountdown = (): void => {
        restartSubmitted.current = false;
        restartRequestError.current = undefined;
        restartOldAnswers.current = 0;
        restartSawDown.current = false;
        setRestartError('');
        setRestartCountdown(RESTART_COUNTDOWN_SECONDS);
        setRestartPhase('counting');
    };

    const cancelRestartCountdown = (): void => {
        restartSubmitted.current = false;
        setRestartCountdown(0);
        setRestartPhase('idle');
    };

    const serviceApi = components?.service.serviceApi;
    const clients = components?.clients ?? [];
    const serviceCompatible = serviceApi !== undefined && clients.length > 0
        ? clients.every(client => client.requiresServiceApi.includes(serviceApi))
        : undefined;
    const blocking = jobBlocking(visibleJob) || restartPhase === 'restarting';
    const installed = Boolean(components?.installed);
    const steps = React.useMemo(() => visibleJob ? buildSteps(visibleJob) : [], [visibleJob]);
    const failureJob = visibleJob && (visibleJob.status === 'failed' || visibleJob.status === 'rolled-back') ? visibleJob : undefined;
    const stepsJob = visibleJob && visibleJob.status !== 'cancelled' ? visibleJob : undefined;
    const waitVersion = visibleJobTarget || 'the new release';

    return <>
        <SectionShell
            icon="package"
            title="Agent service"
            description="The agent service and the web bundle it serves ship as one release. An update installs while the service keeps running, and the restart waits for your confirmation."
            action={<button type="button" className="arkcode-agents-settings-secondary" disabled={refreshing} onClick={refresh}>
                <AgentsIcon name="refresh" size={14} />{refreshing ? 'Refreshing…' : 'Refresh'}
            </button>}
        >
            {!components && !error && <div className="arkcode-agents-settings-loading">Loading component versions…</div>}
            {components && <div className="arkcode-agents-settings-form">
                <p className="arkcode-agents-settings-muted">{components.installed
                    ? 'This service runs from an installed release. Component updates install a new release and restart the service after your confirmation.'
                    : 'This service runs from a source checkout, so component updates are unavailable. An install requires an installed release.'}</p>
                <div className="arkcode-agents-parity-list">
                    <div className="arkcode-agents-parity-row">
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>Agent service</strong>
                                {serviceCompatible !== undefined && <span className={`arkcode-agents-parity-badge ${serviceCompatible ? 'compatible' : 'incompatible'}`}>{serviceCompatible ? 'Compatible' : 'Incompatible'}</span>}
                            </div>
                            <span>{`${components.service.version} · serviceApi ${components.service.serviceApi} · channel ${components.service.channel}`}</span>
                            <span><em>Current release path</em><code>{components.service.current || 'Source checkout'}</code></span>
                            {components.service.previous && <span><em>Previous release path</em><code>{components.service.previous}</code></span>}
                        </div>
                        <div className="arkcode-agents-parity-row-actions arkcode-agents-parity-service-actions">
                            <button
                                type="button"
                                className="arkcode-agents-settings-secondary"
                                aria-label="Check for updates"
                                disabled={busy !== '' || blocking}
                                onClick={checkForUpdates}
                            ><AgentsIcon name={candidateLoading ? 'loader' : 'refresh'} size={14} className={candidateLoading ? 'arkcode-agents-parity-spinner' : undefined} />Check for updates</button>
                            <button
                                type="button"
                                className="arkcode-agents-primary-button"
                                aria-label="Update agent service"
                                disabled={busy !== '' || blocking || !installed}
                                onClick={() => runAction('update')}
                            ><AgentsIcon name={busy === 'update' ? 'loader' : 'package'} size={14} className={busy === 'update' ? 'arkcode-agents-parity-spinner' : undefined} />{busy === 'update' ? 'Updating…' : 'Update'}</button>
                            <button
                                type="button"
                                className="arkcode-agents-settings-secondary"
                                aria-label="Roll back agent service"
                                disabled={busy !== '' || blocking || !installed || !components.service.previous}
                                onClick={() => runAction('rollback')}
                            ><AgentsIcon name={busy === 'rollback' ? 'loader' : 'archive-restore'} size={14} className={busy === 'rollback' ? 'arkcode-agents-parity-spinner' : undefined} />{busy === 'rollback' ? 'Rolling back…' : 'Roll back'}</button>
                        </div>
                    </div>
                    <div className="arkcode-agents-parity-row">
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>Web bundle</strong>
                                <span className={`arkcode-agents-parity-badge ${components.web.compatible ? 'compatible' : 'incompatible'}`}>{components.web.compatible ? 'Compatible' : 'Incompatible'}</span>
                            </div>
                            <span>{`${components.web.version || 'Unknown'} · requires serviceApi ${formatServiceApi(components.web.requiresServiceApi)}`}</span>
                            <span><em>Web current path</em><code>{components.web.current || 'Source checkout'}</code></span>
                            {components.web.previous && <span><em>Web previous path</em><code>{components.web.previous}</code></span>}
                        </div>
                    </div>
                    <div className="arkcode-agents-parity-row">
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>Release feed</strong>
                                <span className={`arkcode-agents-parity-badge ${components.feed.configured ? 'compatible' : 'incompatible'}`}>{components.feed.configured ? 'Configured' : 'Not configured'}</span>
                            </div>
                            <span><em>Feed source</em>{components.feed.configured ? components.feed.source : 'No feed configured'}</span>
                            <span><em>Installation</em>{components.installed ? 'Installed release' : 'Source checkout, component updates are unavailable'}</span>
                        </div>
                    </div>
                </div>
                {(candidateLoading || candidate) && <div className="arkcode-agents-parity-candidate">
                    {candidateLoading && <span><AgentsIcon name="loader" size={14} className="arkcode-agents-parity-spinner" />Checking the release feed</span>}
                    {!candidateLoading && candidate && <>
                        {candidate.candidate
                            ? <span className="arkcode-agents-parity-candidate-line">
                                <strong>{`Available: ${candidate.candidate.version}`}</strong>
                                <span>{`· ${candidate.candidate.size === null ? 'unknown size' : formatMegabytes(candidate.candidate.size)} · ${candidate.candidate.source} ·`}</span>
                                <code>{candidate.candidate.archive}</code>
                                {!candidate.candidate.compatible && <span className="arkcode-agents-parity-badge incompatible">Incompatible</span>}
                            </span>
                            : !candidate.reason && <strong>{`Up to date: ${candidate.current || components.service.version}`}</strong>}
                        {candidate.reason && <span className="arkcode-agents-parity-candidate-note">{candidate.reason}</span>}
                        <span className="arkcode-agents-parity-candidate-note">{`Checked ${formatTimestamp(candidate.checkedAt)}`}</span>
                    </>}
                </div>}
                {stepsJob && <div className="arkcode-agents-parity-steps">
                    <div className="arkcode-agents-parity-steps-head">
                        <strong>{jobTitle(stepsJob)}</strong>
                        {stepsJob.targetVersion && <span>{`Target ${stepsJob.targetVersion}`}</span>}
                        <span>{`Started ${formatTimestamp(stepsJob.startedAt)}${stepsJob.finishedAt ? ` · finished ${formatTimestamp(stepsJob.finishedAt)}` : ''}`}</span>
                        {stepsJob.message && <span>{stepsJob.message}</span>}
                        {stepsJob.logPath && <span>Log <code className="arkcode-agents-parity-path">{stepsJob.logPath}</code></span>}
                    </div>
                    {steps.map(row => {
                        const progress = stepsJob.progress;
                        const showProgress = row.id === 'downloading' && row.state !== 'pending' && Boolean(progress)
                            && ((progress?.receivedBytes || 0) > 0 || (progress?.totalBytes || 0) > 0);
                        const percent = progress && progress.totalBytes > 0
                            ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
                            : null;
                        return <div className={`arkcode-agents-parity-step ${row.state}`} key={row.id}>
                            <div className="arkcode-agents-parity-step-line">
                                <span className="arkcode-agents-parity-step-name">{row.label}</span>
                                <span className={`arkcode-agents-parity-step-state ${row.state}`}>{STEP_STATE_LABELS[row.state]}</span>
                                <span className="arkcode-agents-parity-step-times">{row.startedAt ? `Started ${formatClock(row.startedAt)}` : 'Not started'}{row.finishedAt ? ` · finished ${formatClock(row.finishedAt)}` : ''}</span>
                            </div>
                            {row.message && <span className="arkcode-agents-parity-step-message">{row.message}</span>}
                            {showProgress && <div className={`arkcode-agents-parity-progress ${percent === null ? 'indeterminate' : ''}`}>
                                <div className="arkcode-agents-parity-progress-track">
                                    <span className="arkcode-agents-parity-progress-fill" style={percent === null ? undefined : { width: `${percent}%` }} />
                                </div>
                                <span className="arkcode-agents-parity-progress-text">{`${formatMegabytes(progress?.receivedBytes || 0)} / ${progress && progress.totalBytes > 0 ? formatMegabytes(progress.totalBytes) : 'unknown'}${percent === null ? '' : ` · ${percent}%`}`}</span>
                            </div>}
                        </div>;
                    })}
                </div>}
                {visibleJob?.status === 'ready' && (readyDismissed
                    ? <div className="arkcode-agents-parity-ready">
                        <strong>{`Version ${visibleJob.targetVersion || 'the new release'} is installed and waits for a restart.`}</strong>
                        <span>The running service still serves the previous version.</span>
                        <div className="arkcode-agents-parity-ready-actions">
                            <button type="button" className="arkcode-agents-settings-secondary" onClick={() => setReadyDismissed(false)}>Review restart</button>
                        </div>
                    </div>
                    : <div className="arkcode-agents-parity-ready">
                        <strong>{`Ready to restart${visibleJob.targetVersion ? `: ${visibleJob.targetVersion}` : ''}`}</strong>
                        <p className="arkcode-agents-parity-ready-warning">Restarting the agent service ends every running session and terminal served by it.</p>
                        <label className="arkcode-agents-parity-ready-ack">
                            <input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
                            <span>I understand that the restart ends running sessions and terminals.</span>
                        </label>
                        {restartPhase === 'failed' && <div className="arkcode-agents-parity-failure">
                            <strong>Restart did not complete</strong>
                            <span className="arkcode-agents-parity-job-error">{restartError}</span>
                            {visibleJob.logPath && <span>Log <code className="arkcode-agents-parity-path">{visibleJob.logPath}</code></span>}
                        </div>}
                        <div className="arkcode-agents-parity-ready-actions">
                            {restartPhase === 'counting'
                                ? <>
                                    <button type="button" className="arkcode-agents-primary-button" disabled>{`Restarting in ${restartCountdown} s`}</button>
                                    <button type="button" className="arkcode-agents-settings-secondary" onClick={cancelRestartCountdown}>Cancel countdown</button>
                                </>
                                : restartPhase === 'restarting'
                                    ? <span className="arkcode-agents-parity-ready-restart"><AgentsIcon name="loader" size={14} className="arkcode-agents-parity-spinner" />{`Waiting for version ${waitVersion} on /api/health`}</span>
                                    : restartPhase === 'restarted'
                                        ? <span className="arkcode-agents-parity-ready-restart"><AgentsIcon name="check" size={14} />{`Version ${waitVersion} is running. Reload the window to pick up the new Web bundle.`}</span>
                                        : <>
                                            <button type="button" className="arkcode-agents-settings-secondary" onClick={() => setReadyDismissed(true)}>Later</button>
                                            <button type="button" className="arkcode-agents-primary-button" disabled={!acknowledged || busy !== ''} onClick={startRestartCountdown}>Restart now</button>
                                            <button type="button" className="arkcode-agents-settings-secondary" disabled={busy !== ''} onClick={() => cancelJob(visibleJob)}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel update'}</button>
                                        </>}
                        </div>
                    </div>)}
                {failureJob && <div className="arkcode-agents-parity-failure">
                    <strong>{failureJob.status === 'rolled-back' ? 'Update failed, the previous version stays in service' : 'Update failed'}</strong>
                    <span>{`Failed step: ${failedStepLabel(failureJob)}`}</span>
                    {failureJob.error && <span className="arkcode-agents-parity-job-error">{failureJob.error}</span>}
                    {failureJob.logPath && <span>Log <code className="arkcode-agents-parity-path">{failureJob.logPath}</code></span>}
                    <div className="arkcode-agents-parity-failure-actions">
                        <button
                            type="button"
                            className="arkcode-agents-primary-button"
                            disabled={busy !== '' || !installed}
                            onClick={() => runAction(failureJob.action === 'rollback' ? 'rollback' : 'update')}
                        ><AgentsIcon name="rotate-ccw" size={14} />{busy === 'update' || busy === 'rollback' ? 'Starting…' : 'Try again'}</button>
                    </div>
                </div>}
                {!visibleJob && <p className="arkcode-agents-settings-muted">No update job has run on this service.</p>}
                <ToggleRow
                    title="Follow live updates"
                    description="Keep the release and job rows current while this tab is open. The backend forwards component changes of the service."
                    checked={follow}
                    onChange={toggleFollow}
                />
                <p className="arkcode-agents-settings-muted">IDE updates are in the Ark Code tab. This tab updates the agent service and the web bundle it serves.</p>
                {notice && <div className="arkcode-agents-settings-notice">{notice}</div>}
            </div>}
            {error && <div className="arkcode-agents-settings-error" role="alert">{error}</div>}
        </SectionShell>
        <SectionShell icon="link" title="Connected IDE clients" description="IDE clients that reported to this service in the last 60 seconds. A client whose required API is missing from the service needs a matching IDE or service version.">
            {!components && !error && <div className="arkcode-agents-settings-loading">Loading IDE clients…</div>}
            {components && (clients.length > 0
                ? <div className="arkcode-agents-parity-list">{clients.map(client => <div className="arkcode-agents-parity-row" key={client.id}>
                    <div className="arkcode-agents-parity-row-main">
                        <div className="arkcode-agents-parity-row-title">
                            <strong>{client.version}</strong>
                            <span className={`arkcode-agents-parity-badge ${client.requiresServiceApi.includes(components.service.serviceApi) ? 'compatible' : 'incompatible'}`}>
                                {client.requiresServiceApi.includes(components.service.serviceApi) ? 'Compatible' : 'Incompatible'}
                            </span>
                        </div>
                        <code className="arkcode-agents-parity-path">{client.id}</code>
                        <span>requires serviceApi {formatServiceApi(client.requiresServiceApi)} · last seen {formatTimestamp(client.lastSeen)}</span>
                    </div>
                </div>)}</div>
                : <p className="arkcode-agents-settings-muted">No IDE client reported to this service in the last 60 seconds.</p>)}
        </SectionShell>
    </>;
}
