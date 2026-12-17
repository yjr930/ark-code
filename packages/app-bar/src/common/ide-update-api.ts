/** RPC path of the Ark Code IDE update service. */
export const ideUpdateServicePath = '/services/arkcode-ide-update';

/** Version and release directories of one installed component from `components.json`. */
export interface IdeComponentSummary {
    version: string | null;
    current?: string | null;
    previous?: string | null;
    serviceApi?: number | null;
}

/** One IDE updater job record from `<prefix>/run/jobs/<jobId>.json`. */
export interface IdeUpdateJob {
    jobId: string;
    component?: string;
    action?: string;
    status: string;
    phase?: string;
    targetVersion?: string | null;
    targetPath?: string | null;
    message?: string | null;
    error?: string | null;
    restartRequired?: boolean;
    progress?: { receivedBytes?: number; totalBytes?: number } | null;
    steps?: unknown;
    startedAt?: string;
    finishedAt?: string | null;
    logPath?: string | null;
}

/** Release feed candidate of the Ark Code IDE. */
export interface IdeCandidate {
    version: string;
    size?: number | null;
    source?: string | null;
    archive?: string | null;
    compatible?: boolean;
    reason?: string | null;
}

/** State of the installed IDE and its components. */
export interface IdeUpdateState {
    installed: boolean;
    origin: "installed" | "source";
    version: string;
    releasePath: string | null;
    installPrefix: string | null;
    channel: string | null;
    ide: IdeComponentSummary;
    agentService: IdeComponentSummary;
    pending: {
        jobId?: string;
        component?: string;
        action?: string;
        targetVersion?: string;
        rollbackVersion?: string;
    } | null;
    job: IdeUpdateJob | null;
    message?: string | null;
}

export interface IdeUpdateCheckRequest {
    allowPrerelease?: boolean;
    refresh?: boolean;
}

export interface IdeUpdateCheckResult {
    ok: boolean;
    current?: string | null;
    candidate?: IdeCandidate | null;
    reason?: string | null;
    checkedAt?: string;
}

export interface IdeUpdateStartRequest {
    targetVersion?: string | null;
    allowPrerelease?: boolean;
}

export interface IdeUpdateJobResult {
    jobId?: string;
    status?: string;
    reason?: string | null;
    output?: string | null;
}

export interface IdeRestartResult {
    restarting: boolean;
    reason?: string | null;
}

export interface IdeCancelResult {
    cancelled: boolean;
    reason?: string | null;
}

/**
 * IDE update and rollback operations behind the About dialog.
 *
 * The service reads the installed component registry and jobs under `<prefix>/run/jobs`, runs the
 * installed CLI with `process.execPath`, and never throws for an expected state. Expected failures
 * return their text in `reason` or `message`.
 */
/** Injection token of the RPC proxy of the IDE update service. */
export const IdeUpdateServiceToken = Symbol('IdeUpdateService');

export interface IdeUpdateService {
    getState(): Promise<IdeUpdateState>;

    checkForUpdate(request?: IdeUpdateCheckRequest): Promise<IdeUpdateCheckResult>;

    startUpdate(request?: IdeUpdateStartRequest): Promise<IdeUpdateJobResult>;

    startRollback(request?: IdeUpdateStartRequest): Promise<IdeUpdateJobResult>;

    getJob(jobId: string): Promise<IdeUpdateJob | null>;

    restart(jobId: string): Promise<IdeRestartResult>;

    cancel(jobId: string): Promise<IdeCancelResult>;
}
