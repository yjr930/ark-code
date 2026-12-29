import type {
    AgentSnapshot,
    CacheRetentionValue,
    DeleteCommandApprovalSettings,
    ExtensionDiagnostic,
    ExtensionView,
    GlobalPreferences,
    GlobalSettings,
    McpServerView,
    ModelOption,
    ModelPreferences,
    ModelPresetSettings,
    ModelSpeed,
    ProjectInstructionsSettings,
    PromptAckStatus,
    QueueState,
    SessionAutomationSettings,
    SessionGroup,
    SessionInfo,
    SessionModelOption,
    SkillDiagnostic,
    SkillSelection,
    SkillView,
    SubscriptionAuthFlow,
    TerminalInfo,
    Workspace
} from '../../common/agents-types';
import type { QuestionGroupState } from '../../common/questions';
import type { SubagentSessionState } from '../../common/subagent-types';

/**
 * Payloads of the machine-level Ark Code agent service.
 *
 * The service serializes its own types with Fastify, so these interfaces describe the
 * JSON shapes the IDE backend receives. Types that already exist in `common` are reused
 * and only the service-only fields are declared here.
 */

export interface ServiceHealth {
    status?: string;
    version?: string;
    /** API version of the service; absent on services that predate the component release model. */
    serviceApi?: number;
    home?: string;
}

export interface ServiceSessionAuth {
    authenticated?: boolean;
    username?: string;
}

export type ServiceWorkspace = Workspace;

export interface ServiceSessionStatus {
    id: string;
    state: 'ready' | 'running' | 'error';
    waitingForAnswer?: boolean;
    waitingForApproval?: boolean;
    runtimeId?: string;
    statusRevision: number;
    updateRevision: number;
    errorMessage?: string;
}

/**
 * Snapshot Session payload. Every field the IDE renders is declared by `AgentSnapshot`;
 * the service sends blocking and background questions in two separate arrays.
 */
export interface ServiceSnapshotSession extends AgentSnapshot {
    backgroundQuestions?: QuestionGroupState[];
}

export interface ServiceSnapshotFrame {
    type: 'snapshot';
    session: ServiceSnapshotSession;
}

export interface ServiceAgentEventFrame {
    type: 'agent-event';
    event: unknown;
}

export interface ServiceQueueFrame {
    type: 'queue-state';
    queue: QueueState['queue'];
    queueRevision: number;
    confirmedOperationId?: string;
}

/** Acknowledgement of one prompt, sent only to the socket that sent the prompt. */
export interface ServicePromptAckFrame {
    type: 'prompt-ack';
    clientId: string;
    status: PromptAckStatus;
    itemId?: string;
    error?: string;
}

export interface ServiceSubagentFrame {
    type: 'subagent-state';
    subagents: SubagentSessionState;
}

export interface ServiceModelSpeedFrame {
    type: 'model-speed';
    modelSpeed: ModelSpeed;
}

export interface ServiceModelPresetsFrame {
    type: 'model-presets';
    modelPresets: ModelPresetSettings;
}

export interface ServiceSessionMetaFrame {
    type: 'session-meta';
    groups: string[];
}

export interface ServiceNoticeFrame {
    type: 'notice';
    message?: string;
}

export interface ServiceSessionDeletedFrame {
    type: 'session-deleted';
}

export interface ServiceErrorFrame {
    type: 'error';
    message?: string;
}

export interface ServicePingFrame {
    type: 'ping';
    message?: string;
}

export type ServiceAgentFrame =
    | ServiceSnapshotFrame
    | ServiceAgentEventFrame
    | ServiceQueueFrame
    | ServicePromptAckFrame
    | ServiceSubagentFrame
    | ServiceModelSpeedFrame
    | ServiceModelPresetsFrame
    | ServiceSessionMetaFrame
    | ServiceNoticeFrame
    | ServiceSessionDeletedFrame
    | ServiceErrorFrame
    | ServicePingFrame;

export interface ServiceReadyFrame {
    type: 'ready';
    terminal: TerminalInfo;
    data: string;
    offset: number;
}

export interface ServiceTerminalOutputFrame {
    type: 'output';
    data: string;
    offset: number;
}

export interface ServiceTerminalExitFrame {
    type: 'exit';
    exitCode: number;
}

export interface ServiceTerminalClosedFrame {
    type: 'closed';
}

export interface ServiceTerminalErrorFrame {
    type: 'error';
    message?: string;
    code?: string;
    offset?: number;
}

export type ServiceTerminalFrame =
    | ServiceReadyFrame
    | ServiceTerminalOutputFrame
    | ServiceTerminalExitFrame
    | ServiceTerminalClosedFrame
    | ServiceTerminalErrorFrame;

export interface ServiceSessionsResponse {
    sessions: SessionInfo[];
}

export interface ServiceStatusesResponse {
    statuses: ServiceSessionStatus[];
}

export interface ServiceGroupsResponse {
    groups: SessionGroup[];
}

export interface ServiceSessionMetadata {
    name?: string;
    pinned: boolean;
    archived: boolean;
    groups: string[];
    updatedAt?: string;
}

export interface ServiceModelListResponse {
    models: ModelOption[];
}

export interface ServiceSessionModelListResponse {
    models: SessionModelOption[];
}

export interface ServiceModelRefreshResponse {
    preferences?: ModelPreferences;
    added?: string[];
    errors?: Array<{ provider: string; message: string }>;
}

export interface ServiceSkillsResponse {
    builtin: SkillView[];
    global: SkillView[];
    workspace: SkillView[];
    diagnostics: SkillDiagnostic[];
}

export interface ServiceSkillsSaveResponse extends Partial<ServiceSkillsResponse> {
    selection: SkillSelection;
    reloaded?: number;
}

export interface ServiceExtensionsResponse {
    directory: string;
    extensions: ExtensionView[];
    diagnostics: ExtensionDiagnostic[];
}

export interface ServiceMcpResponse {
    servers: McpServerView[];
    errors: string[];
}

export interface ServiceTerminalsResponse {
    terminals: TerminalInfo[];
}

export type ServiceSubscriptionAuthFlow = SubscriptionAuthFlow;

export type ServiceGlobalSettings = GlobalSettings;

/** `/api/settings/preferences` response. The service keeps the skill selection and the settings defaults here. */
export interface ServicePreferencesResponse {
    agent: GlobalPreferences['agent'];
    files: GlobalPreferences['files'];
    terminal: GlobalPreferences['terminal'];
    skills?: SkillSelection;
    approvals?: DeleteCommandApprovalSettings;
    modelPresets?: ModelPresetSettings;
    sessionAutomation?: SessionAutomationSettings;
    cacheRetention?: CacheRetentionValue;
    projectInstructions?: ProjectInstructionsSettings;
}

export interface ServiceGlobalSettingsInput {
    provider: string;
    model: string;
    thinkingLevel: GlobalSettings['thinkingLevel'];
    steeringMode: GlobalSettings['steeringMode'];
    followUpMode: GlobalSettings['followUpMode'];
    compactionEnabled: boolean;
    retryEnabled: boolean;
    apiKey?: string;
}

/** Attachment payload accepted by the agent WebSocket prompt command. */
export interface ServicePromptAttachment {
    name: string;
    mimeType: string;
    data: string;
}

/** Command sent over the agent WebSocket. The service ignores unknown command types. */
export interface ServiceSessionCommand {
    type: string;
    [key: string]: unknown;
}

export interface ServiceFileSearchEntry {
    path: string;
    score: number;
}

export interface ServiceFileSearchResponse {
    query: string;
    entries: ServiceFileSearchEntry[];
    matches: number;
    total: number;
    truncated: boolean;
    source: string;
    builtAt: number;
    cached: boolean;
}

export interface ServiceFileLink {
    input: string;
    path: string;
    type: 'file' | 'directory';
    absolutePath?: string;
}

export interface ServiceFileLinksResponse {
    links: ServiceFileLink[];
}

export interface ServiceRollbackView {
    id: string;
    targetId: string;
    restoreEntryId: string;
    draft: string;
}

export interface ServiceForkResponse {
    id: string;
}

export interface ServiceCreateSessionResponse {
    id: string;
}

export interface ServiceQueueResponse extends QueueState {
    text?: string;
}
