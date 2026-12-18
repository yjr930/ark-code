/** Shared interface layer for the desktop shell and the Web shell. */
export {
    AgentsUiContext,
    AgentsUiProvider,
    readStored,
    useAgentsUi,
    writeStored,
    type AgentsFileLink,
    type AgentsSessionOpenOptions,
    type AgentsUiPlatform,
    type AgentsUiRuntime
} from './platform';
export {
    AgentsClientStore,
    useAgentsClientState,
    useAgentsSession,
    type AgentsClientListener,
    type AgentsClientState,
    type AgentsNotice,
    type AgentsRetryState,
    type AgentsSessionView
} from './client/agents-client';
export { ConversationView, type ConversationViewProps } from './conversation/conversation-view';
export { SessionFindBar, type SessionFindBarProps } from './conversation/session-find-bar';
export {
    activeConversationFindTarget,
    registerConversationFindTarget,
    type ConversationFindTarget
} from './conversation/conversation-find';
export {
    DEFAULT_SESSION_SEARCH_FILTERS,
    MAX_SESSION_SEARCH_QUERY_LENGTH,
    SessionSearchFiltersPopover,
    SessionSearchInputRow,
    sessionSearchFiltersAreDefault,
    type SessionSearchFiltersPopoverProps,
    type SessionSearchInputRowProps
} from './session-search-controls';
export { SessionSearchPage, type SessionSearchPageProps } from './session-search-page';
export { AgentsComposer, type AgentsComposerProps } from './conversation/composer';
export { MessageView, type MessageViewProps } from './conversation/message';
export { ApprovalCard, type ApprovalCardProps } from './conversation/approval-card';
export { BackgroundQuestions, type BackgroundQuestionsProps } from './conversation/background-questions';
export { TurnView, type TurnViewProps } from './conversation/turn';
export { ToolCallRow, CompactOverview, MessageTime, type QuestionHandlers, type ToolCallRowProps } from './conversation/tool-call';
export { QuestionCard, type QuestionCardProps } from './conversation/question-card';
export { SubagentBadge, SubagentList, subagentCounts, subagentListItems, type SubagentBadgeProps, type SubagentListItem, type SubagentListProps } from './conversation/subagent-badge';
export { ComposerQueue, type ComposerQueueProps } from './conversation/composer-queue';
export { Markdown, looksLikeFilePath, parseSessionLink, sessionLinkFor, type MarkdownProps, type ParsedSessionLink } from './conversation/markdown';
export { appendAttachments, attachmentSizeLabel, encodeAttachment, isSupportedImage, type PendingAttachment } from './conversation/attachments';
export { buildConversationSegments, buildToolCallGroups, contentBlocks, type ConversationSegment, type ToolCallGroup } from './conversation/conversation-segments';
export { SessionList, sessionDisplayTitle, type SessionListProps } from './session-list';
export { AgentsDialog, AgentsNameDialog, type AgentsDialogProps, type AgentsNameDialogProps } from './dialog';
export { AgentsIcon, type AgentsIconName, type AgentsIconProps } from './icons';
export { PopoverSelect, type PopoverSelectGroup, type PopoverSelectOption, type PopoverSelectProps } from './controls/popover-select';
export { AgentsSettingsDialog, type AgentsSettingsDialogProps } from './settings/settings-dialog';
export {
    ExtensionsSettingsSection,
    GeneralSettingsSection,
    McpSettingsSection,
    ProvidersSettingsSection,
    SkillsSettingsSection
} from './settings/sections';
export { agentsSettingsSections, type AgentsSettingsSection, type AgentsSettingsSectionInfo, type AgentsSettingsSectionProps } from './settings/settings-types';
