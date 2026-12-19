/** RPC path of the machine-level Ark Code agent service connection. */
export const agentServiceConnectionPath = '/services/arkcode-agent-service';

/**
 * Connection state of the IDE backend to the machine-level agent service.
 *
 * `unknown` is the state before the first probe; `stopped` means the configured
 * service is not listening; `unreachable` means the probe failed for another
 * reason; `unauthorized` means the service is listening but the stored login is
 * missing or expired; `incompatible` means the service reports a `serviceApi` that
 * this IDE does not support; `connected` means REST and WebSocket calls can proceed.
 */
export type AgentServicePhase = 'unknown' | 'stopped' | 'unreachable' | 'unauthorized' | 'incompatible' | 'connected';

export interface AgentServiceStatus {
    phase: AgentServicePhase;
    /** Base URL of the service, without a trailing slash. */
    url: string;
    username?: string;
    /** Version reported by `/api/health`. */
    version?: string;
    /** `serviceApi` reported by `/api/health`; absent while the service does not report it. */
    serviceApi?: number;
    /** `serviceApi` values this IDE supports. */
    supportedServiceApi?: number[];
    /** Version of this IDE, read from its `package.json`. */
    clientVersion?: string;
    /** Data directory reported by `/api/health`. */
    home?: string;
    /** Service log file used by the lifecycle commands. */
    logPath?: string;
    /** Last connection error, shown by the status command and the shell banner. */
    error?: string;
    updatedAt: number;
}

export interface AgentServiceConnectInput {
    /** Defaults to the stored URL, then to the service configuration in ARKCODE_HOME. */
    url?: string;
    username: string;
    password: string;
    /** Keeps the session cookie in the IDE service connection file for the next start. */
    remember?: boolean;
}

/**
 * Connection and lifecycle operations behind the IDE service commands.
 *
 * The methods never throw for an expected service state: they return the new
 * status and put the failure text in `error`. The Agent shell reads `getStatus`
 * through the frontend status service and reloads its sessions after a
 * transition to `connected`.
 */
export interface AgentServiceConnectionService {
    /** Pass true for a manual probe that bypasses the fresh status cache. */
    getStatus(force?: boolean): Promise<AgentServiceStatus>;

    connect(input: AgentServiceConnectInput): Promise<AgentServiceStatus>;

    disconnect(): Promise<AgentServiceStatus>;

    /** Runs `arkcode start` with the IDE environment and waits for the health check. */
    start(): Promise<AgentServiceStatus>;

    /** Runs `arkcode restart` and checks the new service with the current login. */
    restart(): Promise<AgentServiceStatus>;

    /** Runs `arkcode stop` and disconnects the client. */
    stop(): Promise<AgentServiceStatus>;
}
