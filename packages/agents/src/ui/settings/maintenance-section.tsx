import * as React from 'react';
import type { ComponentAction, ComponentJob, ComponentName } from '../../common/agents-types';
import { useAgentsClientState } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { SectionShell, ToggleRow, errorText } from './sections';
import type { AgentsSettingsSectionProps } from './settings-types';

const JOB_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'rolled-back', 'rolled_back', 'cancelled', 'canceled']);

function jobActive(job: ComponentJob): boolean {
    return !JOB_TERMINAL_STATUSES.has(job.status) && !JOB_TERMINAL_STATUSES.has(job.phase) && job.phase !== 'committed';
}

function formatTimestamp(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatServiceApi(values: number[] | undefined): string {
    return values && values.length > 0 ? values.join(', ') : 'unknown';
}

function componentLabel(component: string): string {
    return component === 'agent-service' ? 'Agent service' : 'Agent web';
}

/**
 * Route segment of the web component. The service route is `/api/components/agents-web/:action`,
 * while a finished job reports its component as `agent-web`; the shared ComponentName type lists the job value.
 */
const WEB_ROUTE_COMPONENT = 'agents-web' as unknown as ComponentName;

/**
 * Component maintenance: versions, compatibility, update and rollback jobs.
 * IDE updates stay with the desktop launcher, so this page never touches the IDE snapshot.
 */
export function MaintenanceSettingsSection(props: AgentsSettingsSectionProps): React.ReactElement {
    const clientState = useAgentsClientState(props.client);
    const components = clientState.components;
    const followed = clientState.componentJob;
    const active = props.active !== false;
    const [follow, setFollow] = React.useState(true);
    const [busy, setBusy] = React.useState<string>();
    const [refreshing, setRefreshing] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [notice, setNotice] = React.useState<string>();

    const refresh = React.useCallback((): void => {
        setRefreshing(true);
        setError(undefined);
        void props.client.loadComponents()
            .catch(reason => setError(errorText(reason)))
            .finally(() => setRefreshing(false));
    }, [props.client]);

    React.useEffect(() => {
        if (active) {
            refresh();
        }
    }, [active, refresh]);

    // The backend pumps the service component stream while the follow mode is on and the section is open.
    React.useEffect(() => {
        if (!active || !follow) {
            return;
        }
        void props.client.watchComponents(true).catch(reason => setError(errorText(reason)));
        return () => {
            void props.client.watchComponents(false).catch(() => undefined);
        };
    }, [active, follow, props.client]);

    const toggleFollow = (value: boolean): void => {
        setFollow(value);
        if (value) {
            refresh();
        }
    };

    const run = (component: ComponentName, action: ComponentAction): void => {
        setBusy(`${component}:${action}`);
        setError(undefined);
        setNotice(undefined);
        void props.client.updateComponent(component, action).then(
            () => setNotice(`${componentLabel(component)} ${action} started. The job continues when this page closes.`),
            reason => setError(errorText(reason))
        ).finally(() => setBusy(undefined));
    };

    const jobs = React.useMemo(() => {
        const list = components?.jobs ?? [];
        if (!followed) {
            return list;
        }
        return list.some(job => job.jobId === followed.jobId)
            ? list.map(job => job.jobId === followed.jobId ? followed : job)
            : [followed, ...list];
    }, [components, followed]);

    const serviceApi = components?.service.serviceApi;
    const clients = components?.clients ?? [];
    const serviceCompatible = serviceApi !== undefined && clients.length > 0
        ? clients.every(client => client.requiresServiceApi.includes(serviceApi))
        : undefined;

    const actions = (route: ComponentName, previous: string | null): React.ReactNode => components?.installed
        ? <div className="arkcode-agents-parity-row-actions">
            <button
                type="button"
                className="arkcode-agents-settings-secondary"
                aria-label={`${componentLabel(route)} update`}
                disabled={Boolean(busy)}
                onClick={() => run(route, 'update')}
            ><AgentsIcon name="refresh" size={14} />{busy === `${route}:update` ? 'Updating…' : 'Update'}</button>
            <button
                type="button"
                className="arkcode-agents-settings-secondary"
                aria-label={`${componentLabel(route)} rollback`}
                disabled={Boolean(busy) || !previous}
                onClick={() => run(route, 'rollback')}
            ><AgentsIcon name="archive-restore" size={14} />{busy === `${route}:rollback` ? 'Rolling back…' : 'Roll back'}</button>
        </div>
        : undefined;

    return <>
        <SectionShell
            icon="package"
            title="Ark Code components"
            description="The agent service and the agent web bundle have independent versions. One component updates at a time, and jobs keep running after this page closes."
            action={<button type="button" className="arkcode-agents-settings-secondary" disabled={refreshing} onClick={refresh}>
                <AgentsIcon name="refresh" size={14} />{refreshing ? 'Refreshing…' : 'Refresh'}
            </button>}
        >
            {!components && !error && <div className="arkcode-agents-settings-loading">Loading component versions…</div>}
            {components && <div className="arkcode-agents-settings-form">
                <p className="arkcode-agents-settings-muted">{components.installed
                    ? `Versions come from the installed release. Release feed: ${components.feed.configured ? components.feed.source : 'not configured'}.`
                    : 'Versions come from the working tree, and component updates require an installed release.'}</p>
                <div className="arkcode-agents-parity-list">
                    <div className="arkcode-agents-parity-row">
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>Agent service</strong>
                                {serviceCompatible !== undefined && <span className={`arkcode-agents-parity-badge ${serviceCompatible ? 'compatible' : 'incompatible'}`}>{serviceCompatible ? 'Compatible' : 'Incompatible'}</span>}
                            </div>
                            <span>{components.service.version} · serviceApi {components.service.serviceApi} · channel {components.service.channel}</span>
                            <span><em>Install directory</em><code>{components.service.current || 'Source checkout'}</code></span>
                            {components.service.previous && <span><em>Previous</em><code>{components.service.previous}</code></span>}
                        </div>
                        {actions('agent-service', components.service.previous)}
                    </div>
                    <div className="arkcode-agents-parity-row">
                        <div className="arkcode-agents-parity-row-main">
                            <div className="arkcode-agents-parity-row-title">
                                <strong>Agent web</strong>
                                <span className={`arkcode-agents-parity-badge ${components.web.compatible ? 'compatible' : 'incompatible'}`}>{components.web.compatible ? 'Compatible' : 'Incompatible'}</span>
                            </div>
                            <span>{components.web.version || 'Not installed'} · requires serviceApi {formatServiceApi(components.web.requiresServiceApi)} · channel {components.service.channel}</span>
                            <span><em>Install directory</em><code>{components.web.current || 'Source checkout'}</code></span>
                            {components.web.previous && <span><em>Previous</em><code>{components.web.previous}</code></span>}
                        </div>
                        {actions(WEB_ROUTE_COMPONENT, components.web.previous)}
                    </div>
                </div>
                <ToggleRow
                    title="Follow live updates"
                    description="Keep the version and job rows current while this section is open. The backend forwards component changes from the service stream."
                    checked={follow}
                    onChange={toggleFollow}
                />
                <div className="arkcode-agents-parity-jobs">
                    <span>Component jobs</span>
                    {jobs.length > 0
                        ? jobs.map(job => <div className={`arkcode-agents-parity-job ${job.status === 'failed' || job.error ? 'failed' : job.status === 'succeeded' ? 'succeeded' : ''}`} key={job.jobId}>
                            <div className="arkcode-agents-parity-row-title">
                                <strong>{job.action === 'rollback' ? 'Rollback' : 'Update'} · {job.component}</strong>
                                <span className={`arkcode-agents-parity-badge ${jobActive(job) ? 'neutral' : job.status === 'succeeded' ? 'compatible' : 'incompatible'}`}>{job.status}</span>
                                {followed?.jobId === job.jobId && <span className="arkcode-agents-parity-badge neutral">Following</span>}
                            </div>
                            <span>Phase {job.phase}{job.targetVersion ? ` · target ${job.targetVersion}` : ''}</span>
                            <span>Started {formatTimestamp(job.startedAt)}{job.finishedAt ? ` · finished ${formatTimestamp(job.finishedAt)}` : ''}</span>
                            {job.message && <span>{job.message}</span>}
                            {job.error && <span className="arkcode-agents-parity-job-error">{job.error}</span>}
                            {job.logPath && <code className="arkcode-agents-parity-path" title={job.logPath}>{job.logPath}</code>}
                        </div>)
                        : <p className="arkcode-agents-settings-muted">No component job has run on this service.</p>}
                </div>
                <p className="arkcode-agents-settings-muted">IDE updates start from the desktop launcher. This section updates the agent service and the agent web bundle.</p>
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
