# Terminal UI Interaction Audit (Ark Code desktop IDE)

Scope: the terminal UI layer of the Ark Code desktop IDE (Electron renderer + Theia 1.74.0 shell + @xterm/xterm 5.5.0 + @xterm/addon-fit 0.10.x). Read-only source inspection; no source file was modified.

Files inspected in full:

- `app/packages/agents/src/ui/terminal/terminal-page.tsx`
- `app/packages/agents/src/ui/terminal/terminal-client.ts`
- `app/packages/agents/src/ui/terminal/terminal-appearance.ts`
- `app/packages/agents/src/ui/terminal/terminal-settings.tsx`
- `app/packages/agents/src/electron-browser/terminal-app.tsx`
- `app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts`

Supporting files inspected for key handling, focus, clipboard and xterm configuration:

- `app/packages/agents/src/electron-browser/agents-paste-contribution.ts`
- `app/packages/agents/src/electron-browser/agents-electron-frontend-module.ts`
- `app/packages/agents/src/ui/keyboard.ts`
- `app/packages/agents/src/ui/conversation/composer-editing.ts`
- `app/packages/agents/src/ui/style/terminal.css`
- `app/packages/app-bar/src/browser/app-host-widget.tsx`, `app-bar-widget.tsx`, `app-bar-service.ts`, `application-shell-with-app-bar.ts`, `title-bar-menu-bar-factory.ts`, `editor-mode-command-registry.ts`
- `app/packages/app-bar/src/common/workbench-mode.ts`
- `app/packages/app-bar/src/browser/app-bar-contribution.ts`
- Theia 1.74.0 installed runtime: `app/node_modules/@theia/core/lib/browser/keybinding.js`, `common-frontend-contribution.js`, `browser-clipboard-service.js`, `packages/@theia/application-package/lib/environment.js`, `@theia/file-search/lib/browser/quick-file-open-contribution.js`, `@theia/workspace/lib/browser/workspace-frontend-contribution.js`, `@theia/navigator/lib/browser/navigator-contribution.js`, `@theia/core/lib/browser/shell/current-widget-command-adapter.js`
- `app/node_modules/@xterm/xterm/lib/xterm.js` (5.5.0, minified; cited by behaviour, not by offset)
- Web shell twin for comparison only: `app/packages/agents-web/src/terminal-client.ts`, `app/packages/agents-web/src/components/Terminal.tsx`, `app/packages/agents-web/src/terminal-preferences.ts`

Environment facts that the findings depend on (all read from source):

- The desktop frontend runs in Electron, so `environment.electron.is()` is true (`is-electron` on the user agent). Therefore Theia registers `ctrlcmd+c`, `ctrlcmd+v` and `ctrlcmd+x` keybindings and enables the `supportCopy` / `supportPaste` / `supportCut` branches (`app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:70-77`, `743-760`).
- Theia's `KeybindingRegistry` listens to `document` `keydown` in the capture phase (`keybinding.js:517-528`) and calls `event.preventDefault()` plus `event.stopPropagation()` for a matched binding (`keybinding.js:440-465`, `545-570`). A key stroke consumed there never reaches xterm's textarea `keydown` listener, so `TerminalClient.handleKey` and xterm's own key evaluation never run.
- `EditorModeCommandRegistry` only blocks Editor-mode feature commands (`app/packages/app-bar/src/browser/editor-mode-command-registry.ts:25-43`, list in `app/packages/app-bar/src/common/workbench-mode.ts:66-105`); it does not block `core.copy`, `core.paste`, `core.cut`, `core.undo`, `core.selectAll`, `core.find`, `core.save`, `core.closeMainTab`, `core.toggleBottomPanel` or `quickFileOpen`, so those bindings stay active while the Terminal app is shown.
- The Terminal app is rendered inside `AppHostWidget` and has `area = 'full'` (`app/packages/agents/src/electron-browser/terminal-app.tsx:20-24`), and the title-row menu bar omits the Theia File/Edit band for every app whose area is not `shell` (`app/packages/app-bar/src/browser/title-bar-menu-bar-factory.ts:54-63`).

---

## Findings

### 1. Copy depends on the renderer async Clipboard API with no Electron clipboard path and no fallback
- Severity: minor
- Scenario: the user copies terminal text on macOS (Cmd+C), with the toolbar Copy button, or with Ctrl+Shift+C on Linux and Windows.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:214-230` (write at line 221), `app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts:22-32`, `app/packages/agents/src/ui/terminal/terminal-page.tsx:585`. No Electron clipboard bridge exists anywhere in the desktop packages; the Theia clipboard service that the composer uses also calls `navigator.clipboard` (`app/node_modules/@theia/core/lib/browser/browser-clipboard-service.js:42-84`).
- Root cause: the copy path calls `navigator.clipboard.writeText(text)` in the renderer, so success depends on document focus and on the renderer permission state rather than on an Electron clipboard IPC call.
- Fix direction: route copy and paste through an Electron clipboard IPC (or Theia `ClipboardService`) and keep the async Clipboard API as the Web-shell path.

### 2. Cmd+C with no selection raises a persistent error notice over the terminal
- Severity: minor
- Scenario: the terminal owns the focus, nothing is selected, the user presses Cmd+C on macOS (a common reflex, also used to abort a prompt in some tools).
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:216-218` (`onNotice('Select terminal text to copy.', true)`), `app/packages/agents/src/ui/terminal/terminal-page.tsx:231-237` (error notices are never auto-dismissed), `terminal-page.tsx:620-625`.
- Root cause: an empty selection is reported as an error, and error notices have no timeout.
- Fix direction: treat an empty selection as a no-op, or emit a non-error hint that auto-dismisses.

### 3. Copy on selection is not implemented
- Severity: minor
- Scenario: the user selects terminal output by mouse and expects it to be on the clipboard (X11 and many terminal emulators behave this way).
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:124` (the selection listener only calls `updateState({ hasSelection })`), no copy call in that listener, no preference for copy on select in `terminal-appearance.ts:1-40`.
- Root cause: selection changes update UI state only; there is no copy-on-select preference or handler.
- Fix direction: add a copy-on-select preference honoured inside the `onSelectionChange` handler.

### 4. Keyboard copy only reaches the terminal while the hidden xterm textarea owns the focus
- Severity: minor
- Scenario: the user selects text, then clicks a terminal tab in the sidebar (or a toolbar button) and presses Cmd+C or Ctrl+Shift+C; nothing is copied.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:67-75` (`focusedTerminalClient` compares `document.activeElement` with `client.terminal.textarea`), `app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts:21`, `terminal-client.ts:180-194` (the custom key handler only runs while the textarea has focus).
- Root cause: the whole copy routing is gated on the xterm textarea being `document.activeElement`; any focus move to the sidebar or the toolbar disables both the Theia COPY handler override and the pane key handler.
- Fix direction: resolve the target pane from the active terminal tab (as the toolbar does at `terminal-page.tsx:585`) instead of from the focused textarea.

### 5. Cmd/Ctrl+V in the terminal is handled by Theia's generic paste command, bypassing `TerminalClient.paste()` and xterm bracketed paste
- Severity: blocker
- Scenario: with the terminal focused, the user presses Cmd+V (macOS) or Ctrl+V (Linux and Windows).
- Evidence: `app/packages/agents/src/electron-browser/agents-paste-contribution.ts:29-33` (the terminal is not handled; the handler is enabled only for the composer), `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:433-450` (the core paste handler reads the clipboard and runs `document.execCommand('insertText', false, text)` on the focused textarea), `common-frontend-contribution.js:757-760` (the `ctrlcmd+v` keybinding), `keybinding.js:440-465` (preventDefault and stopPropagation), `app/packages/agents/src/ui/terminal/terminal-client.ts:237-254` (`paste()` is reachable only from the toolbar button).
- Root cause: xterm expects a native `paste` event on the textarea or `.xterm` element; xterm's paste handler normalises `\r?\n` to `\r` and wraps the payload in `ESC[200~`/`ESC[201~` when DECSET 2004 is active. Because Theia cancels the key stroke and then inserts text through `execCommand('insertText')`, xterm's `input` handler forwards `event.data` as raw input (`_inputEvent`, `insertText` branch), with no bracketed paste wrapping and no newline normalisation.
- Fix direction: register a terminal-focused handler for `CommonCommands.PASTE` (symmetric to `AgentsTerminalCopyContribution`) that calls `TerminalClient.paste()`, or let the native paste event reach the xterm textarea.

### 6. No multiline paste confirmation anywhere
- Severity: major
- Scenario: the user pastes a multi-line command block into a running shell.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:237-254` (no newline inspection or prompt), `terminal-page.tsx:587-592` (the toolbar Paste button calls `paste()` directly), finding 5 for the keyboard path.
- Root cause: both paste paths send the text without inspecting it; combined with finding 5 the keyboard path even sends bare `\n` characters, which readline treats as accept-line, so a multi-line paste can execute line by line.
- Fix direction: confirm multi-line pastes in the terminal client (with a "do not ask again" preference) and route the keyboard path through the bracketed-paste path.

### 7. Keyboard paste does nothing when the terminal pane does not own focus
- Severity: major
- Scenario: the user clicks a terminal tab (focus stays on the tab button), then presses Cmd/Ctrl+V.
- Evidence: `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:435-449` (for an active element that is not an input or textarea the handler runs `document.execCommand('paste')`, which dispatches a native paste on that element and inserts nothing into the terminal), `app/packages/agents/src/electron-browser/agents-paste-contribution.ts:29-33` (no terminal route), `app/packages/agents/src/ui/terminal/terminal-client.ts:237-254` (not reachable from the keyboard).
- Root cause: there is no terminal-aware paste contribution; the generic Theia handler depends on `document.activeElement` being an input or textarea.
- Fix direction: route the paste command into the active terminal pane when the Terminal app has focus, and focus the terminal when the paste starts.

### 8. Middle-click paste is not implemented
- Severity: minor
- Scenario: on Linux the user middle-clicks in the terminal to paste the primary selection.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:107-137` (no mouse handling of the app's own; xterm 5.5.0 only repositions the hidden textarea on `auxclick` button 1), no `auxclick` or `mousedown` handler in `terminal-page.tsx`.
- Root cause: the app has no middle-click paste path; xterm's Linux `auxclick` handler only moves the textarea under the cursor and focuses it. Whether Chromium then performs the primary-selection paste on that textarea is a runtime behaviour I cannot verify from source (assumption: Chromium inserts the primary selection into the focused textarea, which xterm forwards through the `insertText` path without bracketed paste).
- Fix direction: handle middle-click explicitly and call `TerminalClient.paste()` with the primary selection text.

### 9. Right-click has no context menu and mutates the hidden xterm textarea
- Severity: minor
- Scenario: the user right-clicks in the terminal expecting Copy, Paste, Clear or Select All.
- Evidence: no `contextmenu` handler in `app/packages/agents/src/ui/terminal/terminal-page.tsx` or `terminal-client.ts`; Electron shows no default context menu, so xterm's own `contextmenu` listener (`rightClickHandler` in `@xterm/xterm` 5.5.0) runs alone: it moves the hidden textarea under the cursor, focuses it, and on macOS also selects the word under the cursor (`rightClickSelectsWord` defaults to `isMac`) and copies the selection text into the textarea value.
- Root cause: the terminal UI layer never implements a context menu.
- Fix direction: add a `contextmenu` handler that opens Copy / Paste / Select All / Clear entries driven by `hasSelection` and `canPaste`.

### 10. `paste()` does not re-check the connection after the awaited clipboard read
- Severity: minor
- Scenario: the terminal disconnects between pressing Paste and the clipboard promise resolving; the text is dropped without a message.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:238-248` (only the pre-await `canInput()` check at line 238); the Web shell re-checks after the await at `app/packages/agents-web/src/terminal-client.ts:110-115`.
- Root cause: a missing second `canInput()` check after `await navigator.clipboard.readText()`.
- Fix direction: repeat the `canInput()` check after the await and report the drop, mirroring the Web shell.

### 11. Paste gives no feedback on success and silently ignores an empty clipboard
- Severity: minor
- Scenario: the user presses Paste; an empty clipboard or a successful paste are both silent (only errors raise a notice).
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:243-246` (empty text returns silently), `terminal-client.ts:247-248` (no notice after `terminal.paste`), compared with `copy()` which reports success at line 223.
- Root cause: asymmetry between the copy and paste feedback paths.
- Fix direction: report an empty clipboard and a successful paste through the same notice channel, or drop the copy notice as well for symmetry.

### 12. Theia global edit keybindings swallow Ctrl/Cmd+A, F, X, Y, Z and S before xterm sees them
- Severity: blocker (on Linux and Windows; on macOS these are Cmd combos, so readline stays intact)
- Scenario: while typing in the terminal the user presses Ctrl+A (beginning of line), Ctrl+F (forward char), Ctrl+X, Ctrl+Y (yank), Ctrl+Z (SIGTSTP) or Ctrl+S (forward search). The key does not reach the shell, and the IDE runs an unrelated or empty command.
- Evidence: `app/node_modules/@theia/core/lib/browser/keybinding.js:517-528` and `440-465` (capture-phase consumption); `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:770-780` (`ctrlcmd+z`, `ctrlcmd+y`, `ctrlcmd+a`, `ctrlcmd+f`), `746-747` (`ctrlcmd+x`), `824-825` (`ctrlcmd+s`); handlers at `common-frontend-contribution.js:390-411` (CUT, no-op for the empty xterm textarea), `466-482` (UNDO / REDO / SELECT_ALL / FIND, where FIND has an empty execute at line 479-481).
- Root cause: none of these bindings carries a `when` clause that excludes an editable input, and none is suppressed while the terminal has focus; the Theia handlers have no `isEnabled` guard, so `matchKeybinding` always finds an enabled binding and consumes the event.
- Fix direction: scope the Editor command keybindings with a context key (`when: 'editorFocus || ...'`) or add a terminal-focus context key that disables them, or register terminal keybindings with a higher priority that pass the key through.

### 13. Theia global file and workbench keybindings open workbench UI from inside the terminal
- Severity: blocker (on Linux and Windows; on macOS the same keys are Cmd+P, Cmd+O, Cmd+N)
- Scenario: the user presses Ctrl+P (bash previous line), Ctrl+O (operate-and-get-next) or Ctrl+N (next line) while typing in the terminal. The terminal does not receive the key; Quick Open, the open-file dialog or a new untitled editor opens and moves focus away from the terminal.
- Evidence: `app/node_modules/@theia/file-search/lib/browser/quick-file-open-contribution.js:27-47` (`ctrlcmd+p`, handler without `isEnabled`), `app/node_modules/@theia/workspace/lib/browser/workspace-frontend-contribution.js:112-115` and `195-199` (`ctrlcmd+o` bound to `OPEN_FILE` with `isEnabled: () => true` on Windows and Linux, `OPEN` with `isEnabled: () => isOSX` on macOS), `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:704-718` and `846-847` (`ctrlcmd+n` to `NEW_UNTITLED_TEXT_FILE`), `common-frontend-contribution.js:600-612` and `813-814` (`ctrlcmd+j` to `TOGGLE_BOTTOM_PANEL`).
- Root cause: the workbench keybinding set is document-global and the app-host area does not disable it; `editorMode` blocking in `app/packages/app-bar/src/browser/editor-mode-command-registry.ts` does not cover these core commands.
- Fix direction: disable the workbench keybinding scope while the Agent or Terminal app is shown (or use `when` clauses keyed on the app and on terminal focus).

### 14. Ctrl/Cmd+K is consumed as a chord prefix and never reaches the shell
- Severity: major (Ctrl+K is kill-line in bash, zsh and emacs readline)
- Scenario: the user presses Ctrl+K in the terminal on Linux or Windows (or Cmd+K on macOS). The key is swallowed, and the status bar shows "(Ctrl+K) was pressed, waiting for more keys".
- Evidence: `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:827-828` (`ctrlcmd+k s` for `SAVE_WITHOUT_FORMATTING`, registered at `671-673`) and `835-836` (`ctrlcmd+k ctrlcmd+t` for `SELECT_COLOR_THEME`, registered at `683-685`), both with handlers that have no `isEnabled` guard, `keybinding.js:571-600` (a partial match calls preventDefault and stopPropagation and writes the status bar element).
- Root cause: the chord prefix `ctrlcmd+k` is registered unconditionally, so the keybinding tree resolves a partial match before the event can reach xterm.
- Fix direction: give these chords a `when` clause that excludes terminal focus, or remove them from the desktop keymap used by the app areas.

### 15. Ctrl/Cmd+J is swallowed by TOGGLE_BOTTOM_PANEL
- Severity: major (Ctrl+J is line feed in a terminal, used by readline and by some TUIs)
- Scenario: the user presses Ctrl+J (Linux and Windows) in the terminal; the bottom panel toggles in the hidden Editor layout and the shell gets nothing.
- Evidence: `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:600-612` (handler without `isEnabled`), `814` (keybinding `ctrlcmd+j`), `keybinding.js:440-465`.
- Root cause: same global keybinding scope as finding 12.
- Fix direction: same as finding 12.

### 16. Conditional swallowing of Ctrl/Cmd+W and Ctrl+Tab by hidden Editor widgets
- Severity: minor
- Scenario: the user has at least one editor tab open in the Editor app, then returns to the Terminal app and presses Ctrl+W (bash delete-word-backward) or Ctrl+Tab. The key is consumed by `CLOSE_MAIN_TAB` or `NEXT_TAB` and acts on the hidden Editor area instead of the terminal.
- Evidence: `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:560-566` (`CLOSE_MAIN_TAB.isEnabled` is true whenever `getCurrentWidget('main')` is closable, and `getCurrentWidget('main')` reads `mainPanel.currentTitle` at `application-shell.js:1007-1012`), `799-800` (`ctrlcmd+w` on Linux and macOS Electron), `485-489` (`NEXT_TAB.isEnabled` requires `shell.currentTabBar !== undefined`) with `787-788` (`ctrl+tab`).
- Root cause: the enabled state of the tab commands depends on hidden Editor widgets that the Terminal app does not hide from the shell, and the bindings have no terminal-focus guard. This finding is conditional on runtime state (whether the main panel still holds a closable widget or a tab bar); I could not confirm that state from source alone.
- Fix direction: same as finding 12, plus clear the main panel when the app host takes over.

### 17. Ctrl+Alt+letter bindings collide with AltGr input on Windows and with Ctrl+Alt terminal usage
- Severity: minor
- Scenario: on a Windows keyboard layout that uses AltGr (Ctrl+Alt) for characters, or when the user presses Ctrl+Alt+C, Ctrl+Alt+F, Ctrl+Alt+S, Ctrl+Alt+N, Ctrl+Alt+T, Ctrl+Alt+D or Ctrl+Alt+A in the terminal.
- Evidence: `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:759-760` (`COPY_PATH` with `when: '!editorFocus'`, which is true while the terminal has focus), `783` (`REPLACE`), `791`, `797`, `803`, `831`, `850`; `keybinding.js:440-465`.
- Root cause: `Ctrl+Alt` combinations are bound globally with `!editorFocus` or no `when` clause at all.
- Fix direction: exclude terminal focus from these bindings and ignore events where `event.getModifierState('AltGraph')` is true.

### 18. No terminal-scoped keyboard shortcuts at all
- Severity: major
- Scenario: the user wants to create, close, switch, clear or search terminals or to change the font size from the keyboard while inside the terminal.
- Evidence: the only key handlers in the terminal UI are the tooltip Escape handler at `terminal-page.tsx:104-108`, the tab-list navigation at `terminal-page.tsx:445-465` and `545` (ArrowUp, ArrowDown, Home, End, only while a tab button has focus), and the copy handler at `terminal-client.ts:180-194`. `TerminalClient` registers no other key binding; `terminal-page.tsx` registers none.
- Root cause: the Terminal app relies entirely on pointer interaction plus the global Theia keybindings, none of which target the terminal list.
- Fix direction: add terminal-scoped shortcuts (new, close, next, previous, clear, find, font size, focus terminal) either as Theia keybindings with a terminal context or inside the pane key handler.

### 19. Alt+R can be swallowed while a workspace file is selected
- Severity: minor
- Scenario: on macOS, Linux or Windows the user presses Alt+R (revert-line in bash) while an editor selection holds a file in the workspace.
- Evidence: `app/node_modules/@theia/navigator/lib/browser/navigator-contribution.js:166-177` (`REVEAL_IN_NAVIGATOR` is enabled when the current selection URI is in the workspace) with `452-454` (keybinding `alt+r` without `when`).
- Root cause: an unguarded `alt+r` binding whose `isEnabled` depends on the global selection service rather than on focus. This is conditional on the current selection (assumption: the SelectionService keeps the last selected file).
- Fix direction: add `when: 'filesExplorerFocus || editorFocus'` to the reveal binding.

### 20. No find-in-terminal; Ctrl/Cmd+F does nothing
- Severity: major
- Scenario: the user wants to search the scrollback and presses Ctrl+F (Linux, Windows) or Cmd+F (macOS).
- Evidence: `app/packages/agents/src/ui/terminal/terminal-client.ts:1-2` and `118` (only `FitAddon` is imported and loaded), no `@xterm/addon-search` in `app/packages/agents/package.json:24`, no search UI in `terminal-page.tsx`; `common-frontend-contribution.js:479-481` and `780` (the global `ctrlcmd+f` resolves to an empty `FIND` handler).
- Root cause: the search addon was never added, and the key that would open a find bar is bound to a no-op command in Theia.
- Fix direction: load `@xterm/addon-search`, add a find bar with next/previous, and bind Ctrl/Cmd+F to it while the terminal has focus.

### 21. No link detection: URLs and paths in output are not clickable
- Severity: major
- Scenario: output prints a URL, a file path or a compiler message with a line number; the user tries to click it.
- Evidence: `terminal-client.ts:1-2` and `118` (no `@xterm/addon-web-links`, no `registerLinkProvider` call anywhere in `terminal-client.ts` or `terminal-page.tsx`), `app/packages/agents/package.json:24` (only `@xterm/addon-fit`).
- Root cause: xterm's link service has no providers registered, so hover and click do nothing.
- Fix direction: load a link provider (the web-links addon for URLs, a custom provider for file:line paths that opens the Editor) and an activation modifier.

### 22. Bell events are dropped
- Severity: minor
- Scenario: a shell or TUI sends BEL to signal command completion.
- Evidence: `terminal-client.ts:107-117` (no bell option, no `terminal.onBell` subscription; xterm 5.5.0 raises `onBell` only, with no built-in visual bell). No notification or tab indicator code in `terminal-page.tsx`.
- Root cause: the application never subscribes to `onBell`.
- Fix direction: subscribe to `onBell` and surface a tab indicator, a visual flash, or an Electron notification.

### 23. Tab titles never follow the program title (OSC 0/2)
- Severity: minor
- Scenario: the user runs `vim`, `ssh` or a shell that sets the window title with OSC escape sequences; the tab keeps showing "Terminal N".
- Evidence: no `onTitleChange` subscription in `terminal-client.ts`; the title comes from the host (`app/packages/agent-service/src/terminal.ts:73` sets `Terminal ${number}` at creation) and is only refreshed through `onInfo`.
- Root cause: the pane ignores xterm's title events and the host does not parse OSC titles.
- Fix direction: subscribe to `onTitleChange`, send the title to the host (or render it locally) and show it in the sidebar tab.

### 24. No clear-scrollback and no restart control
- Severity: minor
- Scenario: the terminal output is noisy or the shell is in a bad state; the user looks for Clear or Restart.
- Evidence: `terminal-page.tsx:581-598` (toolbar has Copy, Paste, Fit only), `terminal-page.tsx:611-617` (statusbar has Retry, which calls `retry()`), `terminal-client.ts:355-380` (`retry()` reattaches; there is no `terminal.clear()` call and no restart RPC use).
- Root cause: the toolbar and the client expose no clear or restart action.
- Fix direction: add a Clear action (`terminal.clear()` plus scrollback reset) and a Restart action (close and create a terminal with the same profile).

### 25. Selecting a tab, creating a terminal, or using a toolbar button leaves keyboard focus outside the terminal
- Severity: minor
- Scenario: the user clicks a terminal tab in the sidebar, clicks New terminal, or presses Copy, Paste, Fit or Retry, then starts typing. The keystrokes go to the focused button or nowhere, and the shell does not receive them.
- Evidence: `app/packages/agents/src/ui/terminal/terminal-page.tsx:161-163` (the pane only reacts to `active` changes), `app/packages/agents/src/ui/terminal/terminal-client.ts:256-263` (focus is taken only when `document.activeElement === document.body`); tab clicks at `terminal-page.tsx:544`, New terminal at `terminal-page.tsx:525` and `644`, toolbar buttons at `terminal-page.tsx:581-598`, Retry at `terminal-page.tsx:611-617`.
- Root cause: the focus condition excludes any focused button, and Chromium gives a clicked button focus, so the terminal is not focused after those actions.
- Fix direction: focus the active terminal textarea when the pane becomes active or when the user activates the tab or the New terminal entry, keeping a pointer-down focus rule for the toolbar.

### 26. The Terminal app has no activation hook, so app switching does not focus the terminal
- Severity: minor
- Scenario: the user switches from the Agents app to the Terminal app with the app rail; the terminal does not receive keyboard input until it is clicked.
- Evidence: `app/packages/agents/src/electron-browser/terminal-app.tsx:20-52` (no `activate()` method, although `AppContribution.activate` exists at `app/packages/app-bar/src/browser/app-bar-contribution.ts:15`), `app/packages/app-bar/src/browser/app-host-widget.tsx:39-45` (activation only focuses the host `div` with `tabIndex = -1`).
- Root cause: activation of the app host focuses the host node, and nothing forwards the focus request to the terminal pane. This depends on the previous focus state at runtime: when the previously focused element was inside the unmounted app content, the browser resets focus to `document.body` and the pane's `document.activeElement === document.body` check does focus the terminal; when focus stayed on a still-mounted element outside the app host, it does not.
- Fix direction: implement `activate()` on `TerminalApp` (or an activation callback passed to `TerminalPage`) that focuses the active terminal textarea.

### 27. Accessibility wiring of the terminal pane, the tab list and the resize rail is incomplete
- Severity: minor
- Scenario: a screen reader user navigates the terminal tabs and the pane, or a keyboard-only user wants to resize the sidebar.
- Evidence: `terminal-page.tsx:177-184` (the pane is `role="tabpanel"` without `aria-labelledby` and without an `id` that the tab can reference, see `terminal.css:393-397`), `terminal-page.tsx:536-546` (the tab has no `aria-controls`), `terminal-page.tsx:568` (the rail is `role="separator"` with no `tabIndex`, no `aria-valuenow`, `aria-valuemin`, `aria-valuemax` and no key handler, unlike the file browser separator in `app/packages/agents-web/src/components/Files.tsx:156`), `terminal-client.ts:107-117` (xterm `screenReaderMode` left at its default `false`). What works: the hidden textarea carries `aria-label` (`terminal-client.ts:120`), the tab list has `role="tablist"`, `aria-orientation` and roving `tabIndex` (`terminal-page.tsx:523`, `539-542`).
- Root cause: missing ARIA attributes and no keyboard handling on the separator.
- Fix direction: link tab and pane with `aria-controls` and `aria-labelledby`, make the separator focusable with arrow-key resize and value attributes, and expose `screenReaderMode` as an option.

### 28. Error notices never auto-dismiss and cover the terminal output
- Severity: minor
- Scenario: any error notice (copy failure, input rejection, clipboard error) stays at the top right of the pane area and covers the right part of the first terminal rows until dismissed.
- Evidence: `terminal-page.tsx:231-237` (only non-error notices get the 2800 ms timer), `terminal-page.tsx:620-625` (the notice is rendered inside `.arkcode-terminal-panels` above the panes), `app/packages/agents/src/ui/style/terminal.css:417-435` (`position: absolute; z-index: 20; max-width: min(360px, ...)`).
- Root cause: the auto-dismiss guard excludes errors and the notice is positioned over the terminal content.
- Fix direction: give errors a longer timeout with a dismiss button still available, or move notices into the header or status bar.

### 29. Typing into an exited or disconnected terminal raises one error notice per keystroke
- Severity: minor
- Scenario: the shell exits; the user keeps typing or pasting; every keystroke raises "This terminal has exited. Create a new terminal to run commands."
- Evidence: `terminal-client.ts:200-206` (`sendInput` calls `onNotice` for every rejected input), `terminal-client.ts:196-198` (`canInput` false after exit or disconnect), `terminal-page.tsx:620-625` (the notice is replaced each time). xterm keeps its cursor and accepts keystrokes locally.
- Root cause: input rejection is reported per event with no deduplication and no input lock.
- Fix direction: disable stdin (`disableStdin` or a focus guard) once the terminal is not usable, and raise the notice once per state change.

### 30. No font size shortcuts and no zoom control; font size is only reachable through the settings dialog
- Severity: minor
- Scenario: the user wants larger terminal text quickly.
- Evidence: `terminal-settings.tsx:244-259` (number input, min and max from `terminal-appearance.ts:29-30`), `terminal-page.tsx:581-598` (no font size buttons), no key handler for font size in `terminal-page.tsx` or `terminal-client.ts`; the settings dialog is opened only from the sidebar button at `terminal-page.tsx:563-566`.
- Root cause: the appearance controls exist only inside the settings dialog and have no keyboard shortcut.
- Fix direction: add zoom in, zoom out and reset shortcuts (terminal-scoped) and plus or minus controls next to the Fit button.

### 31. The terminal settings dialog does not take focus, has no focus trap, and Escape only works when focus is already inside
- Severity: minor
- Scenario: the user clicks Settings in the terminal sidebar and presses Escape, or tabs through the fields.
- Evidence: `app/packages/agents/src/ui/dialog.tsx:19-31` (focus is moved only when `initialFocus === 'container'`, Escape is handled on the dialog `onKeyDown`), `terminal-settings.tsx:148-153` (the dialog is created without `initialFocus`), `terminal-page.tsx:563-566` (the opening button keeps focus).
- Root cause: `AgentsDialog` relies on a bubbled key event from inside the dialog and no focus management is requested by the terminal settings dialog.
- Fix direction: pass `initialFocus="container"` (or focus the first field) and handle Escape on the window while the dialog is open.

### 32. Restored active tab falls back to one shared storage key when the workspace path is unavailable
- Severity: minor
- Scenario: `getState()` fails or returns no workspace path; the terminal page reads and writes the bare `terminal.active` key, so all workspaces share one restore slot.
- Evidence: `terminal-page.tsx:12` (`ACTIVE_TAB_KEY`), `terminal-page.tsx:216` (`storageKey` uses the bare key when `workspacePath` is empty), `terminal-page.tsx:349-362` (path comes from `getState()` and failures are swallowed).
- Root cause: the storage key is per workspace only when the path is known, and the failure path shares the fallback key.
- Fix direction: derive the key from a stable workspace identifier rather than the path, and skip restore and write when no workspace is known.

### 33. Closing a terminal whose shell is still running has no confirmation
- Severity: minor
- Scenario: the user clicks the close button on a tab with a running process, or on the active tab with unsaved terminal work.
- Evidence: `terminal-page.tsx:550-557` (close button calls `closeTab`), `terminal-page.tsx:417-438` (`closeTab` calls `service.closeTerminal` immediately), no confirmation dialog anywhere in the terminal layer.
- Root cause: the close action is immediate, and the host destroys the terminal.
- Fix direction: confirm before closing a terminal whose status is `running`, or offer an undo, and show the running command in the prompt when the host can report it.

---

## Verified working capabilities (coverage evidence)

1. Mouse drag selection: xterm's default `SelectionService` is untouched (no `mousedown` handler in `terminal-page.tsx`), and xterm focuses its textarea on mousedown (`@xterm/xterm` 5.5.0 MouseService and SelectionService), so selection and focus coexist. The pane CSS does not disable selection (`app/packages/agents/src/ui/style/terminal.css:393-416`); only the sidebar resize state sets `user-select: none` (`terminal.css:8-12`).
2. Double-click word selection, triple-click line selection and Alt+drag block selection: xterm's default mouse handling covers `detail` 1, 2 and 3 and column-select mode (`handleMouseDown`, `shouldColumnSelect` in the xterm bundle); the app registers no conflicting mouse handler.
3. Copy on macOS with Cmd+C, including the empty textarea problem described in `agents-terminal-copy-contribution.ts`: the Theia COPY command is intercepted in the capture phase, and `AgentsTerminalCopyContribution` (`agents-terminal-copy-contribution.ts:20-33`) plus `focusedTerminalClient` (`terminal-client.ts:67-75`) route the command to `TerminalClient.copy()` before the core handler would copy the empty xterm textarea. The routed handler is enabled exactly while the xterm textarea is the active element, and the handler registered later has priority (`command.js:155-175`, `getActiveHandler` at `command.js:255-270`).
4. Copy on Linux and Windows with Ctrl+Shift+C: handled by the pane key handler (`terminal-client.ts:180-194`) which matches `ctrlKey && shiftKey && !metaKey` and calls `copy()`. No higher-priority Theia binding exists for `ctrl+shift+c` (the only related binding is the `ctrl+k ctrl+shift+c` chord in `workspace-frontend-contribution.js`).
5. Ctrl+C as SIGINT: on macOS Ctrl+C is not a Theia keybinding (`ctrlcmd` is Cmd), so xterm sends `^C`; on Linux and Windows the COPY keybinding resolves to `client.interrupt()` (`agents-terminal-copy-contribution.ts:27-30`), which writes `\x03` (`terminal-client.ts:233-235`). The behaviour is documented in the settings dialog (`terminal-settings.tsx:271`).
6. Toolbar Copy, Paste and Fit with hover and focus tooltips, disabled states and ARIA wiring (`terminal-page.tsx:84-113`, `581-598`), plus the copy hint built from the client OS (`app/packages/agents/src/ui/keyboard.ts:6-10`, `terminal-settings.tsx:271`).
7. Toolbar Paste path uses `navigator.clipboard.readText()` and `terminal.paste(text)` (`terminal-client.ts:237-254`), which goes through xterm's `paste` function: `\r?\n` is converted to `\r` and the payload is wrapped in bracketed paste markers when the application enabled DECSET 2004 (`@xterm/xterm` 5.5.0 paste module, `ignoreBracketedPasteMode` left at its default `false`). After pasting, focus moves into the terminal (`terminal-client.ts:248`).
8. Copy and error feedback through the status toast with `role="status"` and `role="alert"` (`terminal-page.tsx:620-625`).
9. Terminal keys that are not bound by Theia reach the shell, including Ctrl+B, Ctrl+D, Ctrl+E, Ctrl+G, Ctrl+H, Ctrl+L, Ctrl+R, Ctrl+T, Ctrl+U, Tab (completion), Shift+Tab, Alt+B, Alt+F, Alt+D, Alt+Backspace, Escape and the arrow keys: Theia registers no `ctrlcmd` binding for those letters (only the `ctrlcmd+k` chord prefix is relevant, finding 14), and xterm's `_keyDown` only cancels the event after it has sent the key. Alt+C and Alt+M are not swallowed because `COLLAPSE_PANEL` and `TOGGLE_MAXIMIZED` are `CurrentWidgetCommandAdapter` commands whose `isEnabled` is false when no tab bar contains the event target (`current-widget-command-adapter.js:25-36`).
10. Navigator bindings that could conflict are guarded by `filesExplorerFocus`: F2 rename, Del and Cmd+Backspace delete, Ctrl/Cmd+I toggle hidden files (`navigator-contribution.js:455-469`) do not intercept keys in the terminal.
11. IME composition: composition start and end are tracked on the host (`terminal-client.ts:127-130`), the pane key handler returns `true` for composing events and keyCode 229 (`terminal-client.ts:181-183`), and Theia's keybinding registry skips IME keydowns (`keybinding.js:517-527`).
12. Scrollback and wheel scrolling: `scrollback: 100000` (`terminal-client.ts:114`), no custom wheel handler is attached (`attachCustomWheelEventHandler` is not used), the xterm stylesheet is imported (`agents-electron-frontend-module.ts:6`), and the pane CSS only changes the viewport background (`terminal.css:413-416`), so the native xterm viewport scrollbar and wheel scrolling apply.
13. Refit and resize behaviour: a `ResizeObserver` on the host schedules a fit (`terminal-client.ts:125-126`, `303-311`); fit is skipped for hidden panes (`terminal-client.ts:314`); the viewport position is preserved (scroll to bottom if already at bottom, otherwise restore the line at `terminal-client.ts:321-331`); the size is pushed to the host only when it changed (`terminal-client.ts:332-340`); a font change triggers a refit (`terminal-client.ts:269-276`).
14. Font appearance changes apply to open panes immediately and persist through storage (`terminal-page.tsx:252-259`, `terminal-settings.tsx:111-115`, `terminal-appearance.ts:31-40`), with range validation 10 to 30 pixels (`terminal-appearance.ts:29-30`, `terminal-settings.tsx:244-259`).
15. Theme updates: `TerminalApp` follows the Theia colour theme (`terminal-app.tsx:71-81`) and each pane rebuilds its xterm theme from CSS variables (`terminal-client.ts:149-172`).
16. Multiple terminals: panes stay mounted while hidden so buffers survive tab switches (`terminal-page.tsx:130-184`, `hidden={!props.active}` plus `.arkcode-terminal-pane[hidden] { display: none }` at `terminal.css:399-401`); the active pane is restored per workspace from storage (`terminal-page.tsx:349-380`); terminals live in the host and reattach replays history (`terminal-client.ts:355-380`).
17. Tab list interaction: roving `tabIndex`, `aria-selected`, ArrowUp, ArrowDown, Home and End navigation while a tab button has focus (`terminal-page.tsx:445-465`, `536-546`).
18. Sidebar resize by pointer drag with clamping between 180 and 420 pixels and persistence (`terminal-page.tsx:467-490`, `12-16`).
19. Connection and status feedback: status badge with tone, per-tab status dots, the status bar with the last client message and time, and the Retry button (`terminal-page.tsx:531-534`, `574-578`, `601-618`).
20. Tooltip behaviour: opens on hover and focus, closes on blur, contains `role="tooltip"` and `aria-describedby`, and closes on Escape (`terminal-page.tsx:84-113`).
21. Click-to-focus: clicking anywhere in the terminal area focuses the hidden textarea through xterm's own mousedown handler, and the pane's custom key handler then receives keys.

---

## Runtime assumptions that the findings rest on

- `environment.electron.is()` returns `true` in the desktop renderer (`app/node_modules/@theia/application-package/lib/environment.js:31-37`, implemented by the `is-electron` user-agent check), so `ctrlcmd+c`, `ctrlcmd+v` and `ctrlcmd+x` are registered and the `supportCopy` / `supportPaste` / `supportCut` branches are active. If a build ever ran the agents frontend as a plain browser page, finding 5 would change shape: the native paste event would reach the xterm textarea and bracketed paste would work.
- Chromium's `document.execCommand('insertText', false, text)` on a textarea inserts the whole string, including `\n`, and fires one `input` event with `inputType === 'insertText'`; xterm 5.5.0 forwards that `event.data` through `triggerDataEvent` (the `_inputEvent` `insertText` branch, guarded by `(!e.composed || !this._keyDownSeen)`; `_keyDownSeen` is reset on `keyup`, so the guard passes because the keydown was consumed by Theia at document level and never reached the textarea). If Chromium split the inserted string or rejected embedded newlines, only the details of finding 5 would change, not the bypass of the bracketed paste path.
- No Electron permission handler is installed in the desktop packages, so the renderer keeps Electron's default permission behaviour for `navigator.clipboard.readText()` and `writeText()`; the copy and paste results in findings 1 and 10 assume the document has focus when those calls run.
- Findings 16 and 19 depend on hidden Editor state (a closable main-area widget, a main-area tab bar, a selected workspace file) that I could not confirm from source alone.
- The Web shell (browser gateway) is a separate implementation that repeats most of the same gaps: no search addon, no link provider, no context menu, no terminal-scoped shortcuts and no paste confirmation in `app/packages/agents-web/src/terminal-client.ts` and `app/packages/agents-web/src/components/Terminal.tsx`.

## xterm addons actually loaded

- `@xterm/addon-fit` only, in both the desktop client (`terminal-client.ts:1`, `118`) and the Web client (`agents-web/src/terminal-client.ts:2`).
- No search addon, no web-links addon, no webgl or canvas addon, no unicode11 addon, no serialize addon, and no custom `registerLinkProvider` call.
