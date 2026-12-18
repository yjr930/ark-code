import * as React from '@theia/core/shared/react';

/**
 * True while the in-session find bar searches tool calls, so lazily mounted tool detail bodies
 * render their Arguments, Result and compact Summary content for matching.
 */
export const ConversationFindToolContentContext = React.createContext(false);
