# Terminal Feature Audit — Integration and PTY Service Layer

Read-only source inspection of the Ark Code desktop IDE (Electron + Node agent-service) and the Web client. No source files were modified. All paths are relative to `/Users/jirong.you/workspace/addtional/`.

## Method and scope

Inspected the six scoped files plus the surrounding terminal clients, Theia frontend/backend contributions, generated frontend module list, Electron preload/main bridge, Theia keybinding/menu infrastructure, and the xterm.js/node-pty sources bundled in `app/node_modules/`.

Important build fact: `app/src-gen/frontend/index.js:98` loads the Ark Code agents frontend module, and `:104`, `:101`, `:102`, `:110`, `:125`, `:129`, `:131` also load Theia's Monaco, Editor, Problems, Editor Preview, Terminal, Notebook, and Search contributions. Therefore Theia keybindings from those bundled packages are active in the desktop IDE even though the Ark Code terminal is not a Theia terminal widget.

## Environment facts and assumptions

- Electron version is `42.3.0` (`app/package.json:114`); xterm.js is `5.5.0`; Theia core is `1.74.0`.
- Desktop window options: `contextIsolation: true`, `sandbox: false`, `nodeIntegration: false`, `enableDeprecatedPaste: true` (`app/node_modules/@theia/core/lib/electron-main/electron-main-application.js:385-395`).
- Preload exposes `electronTheiaCore` through `contextBridge` (`app/node_modules/@theia/core/lib/electron-browser/preload.js:238`).
- Theia keybinding dispatch is installed as a **document capture-phase** `keydown` listener (`app/node_modules/@theia/core/lib/browser/keybinding.js:528`) and cancels matched events with `preventDefault()` and `stopPropagation()` (`keybinding.js:436-451`, `:552-565`). xterm listens on the hidden textarea's own capture-phase listeners (`app/node_modules/@xterm/xterm/src/browser/Terminal.ts:377-386`), so Theia sees the key first in Electron.
- **Runtime assumption A (Electron menu accelerators):** Theia assigns native Electron roles to Copy/Cut/Paste/Select All and deletes the command `execute` callback (`app/node_modules/@theia/core/lib/electron-browser/menu/electron-main-menu-factory.js:166-174`, `:185-210`). Whether a native menu accelerator or the renderer keybinding runs first for a given key is decided by Electron/Chromium at runtime; the source proves the two paths have different behavior, not which one wins on every platform.
- **Runtime assumption B (clipboard permission):** Whether `navigator.clipboard.readText()` / `writeText()` succeeds in Electron or a browser depends on secure-context/origin and permission state at runtime; no clipboard permission handler was found in the inspected Theia main-process or Ark Code source, so the audit reports the code paths and their fallbacks, not a fixed runtime verdict.
- **Runtime assumption C (active context keys):** `terminalFocus`, `problemsFocus`, `searchViewletFocus`, `notebookEditorFocused`, `inputFocus` and similar keys are false in Ark Code's custom terminal panes unless the respective Theia widget owns focus. The Ark Code terminal is a React component in an `AppContribution` (`app/packages/agents/src/electron-browser/terminal-app.tsx:20-25`), not a Theia `TerminalWidget`.

---

## Findings

### 1. Terminal panes have no Theia terminal focus context, so global Theia keybindings run before xterm can receive terminal keystrokes

- **Severity:** major
- **Interaction scenario:** A user presses a shortcut that Theia registers globally while focus is in an Ark Code terminal pane (e.g. Ctrl/Cmd+C, V, X, A, F, K, T, W, +/-, Tab combinations). The Theia capture-phase handler consumes the event before xterm's hidden textarea handler runs.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/keybinding.js:528` (capture-phase listener), `:538-568` (`run`), `:436-451` (`executeKeyBinding` cancels and stops propagation).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:743-858` (global Arc-agnostic keybindings).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:67-75` (focus detection uses `document.activeElement === client.terminal.textarea`), `:180-194` (xterm custom key handler only handles copy).
  - `app/node_modules/@theia/terminal/lib/browser/terminal-frontend-contribution.js:183-190` sets `terminalFocus` only when `this.shell.activeWidget instanceof TerminalWidget`; Ark Code's terminal never sets it. Its terminal-scoped passthroughs at `:726-867` (including `ctrlcmd+c`, `ctrlcmd+v`, `ctrlcmd+f`, `ctrlcmd+k`, Ctrl+A..Z) therefore do not apply to Ark Code panes.
- **Root cause:** The custom terminal app does not participate in Theia's terminal context key or terminal-scoped keybinding passthrough; it relies on overriding individual global commands.
- **Fix direction:** Give Ark Code terminal panes a real focus context and register terminal-scoped keybindings/passthroughs (or a single key router) instead of allowing global Theia bindings to intercept terminal keys.

### 2. Ctrl/Cmd+C has no terminal-scoped keybinding; on Windows/Linux it always interrupts, even when text is selected, and macOS relies on an `activeElement` handler

- **Severity:** major
- **Interaction scenario:** On Windows/Linux the user selects terminal text and presses Ctrl+C expecting copy; the code calls `client.interrupt()` and sends `\x03`. On macOS Cmd+C copies only when `document.activeElement` is exactly the xterm `<textarea>`; if focus is on the toolbar/sidebar, the global Theia copy command runs instead and copies the empty hidden textarea. The settings hint documents these behaviors (`app/packages/agents/src/ui/terminal/terminal-settings.tsx:269-272`, `app/packages/agents/src/ui/keyboard.ts:7-10`).
- **Evidence:**
  - `app/packages/agents/src/electron-browser/agents-terminal-copy-contribution.ts:19-32` (handler registration, `isEnabled: focusedTerminalClient() !== undefined`, `isOSX ? client.copy() : client.interrupt()`).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:67-75` (activeElement check), `:180-194` (Ctrl+Shift+C / Cmd+C custom key handler), `:214-235` (`copy`, `interrupt`).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:750-754` (global `ctrlcmd+c` with no `when`).
  - `app/packages/agents/src/electron-browser/agents-electron-frontend-module.ts:43-44` (contribution bound only in the Electron frontend).
- **Root cause:** There is no terminal-selection-aware copy/interrupt policy and no focus-scoped keybinding; the copy command override is global and decides platform behavior inside `execute`.
- **Fix direction:** Add a terminal-focus keybinding with copy-selection-on-platform rules (e.g. copy when selection exists, interrupt otherwise) and avoid relying on a global command handler.

### 3. No terminal paste contribution exists; Ctrl/Cmd+V falls through to Theia's generic paste handler and bypasses xterm paste semantics

- **Severity:** major
- **Interaction scenario:** In Electron with focus in a terminal, Ctrl/Cmd+V is intercepted by Theia's `ctrlcmd+v` keybinding (`supportPaste` is true in Electron). `AgentsPasteContribution` is enabled only for the composer; the core Theia paste handler then sees the xterm hidden `<textarea>` as an `HTMLTextAreaElement`, reads text through `ClipboardService`, and inserts it with `document.execCommand('insertText', false, text)`. That reaches xterm's `_inputEvent` (`Terminal.ts:1172-1190`) and sends raw text, skipping xterm's `prepareTextForTerminal` (`\r?\n` → `\r`) and bracketed-paste framing (`Clipboard.ts:13-26`, `:51-56`). The toolbar Paste button instead uses `navigator.clipboard.readText()` + `xterm.paste()`, which does normalize and bracket the text (`terminal-client.ts:237-254`).
- **Evidence:**
  - `app/packages/agents/src/electron-browser/agents-paste-contribution.ts:22-46` (`isEnabled` only `activeComposerEditingTarget() !== undefined`), `:54-60` (`document.execCommand('paste')`).
  - `app/packages/agents/src/ui/conversation/composer-editing.ts:44-49` (`activeComposerEditingTarget` requires the registered composer element to be `document.activeElement`).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:756-760` (`ctrlcmd+v` only when `supportPaste`), `:433-445` (Electron generic paste uses `clipboardService.readText` + `execCommand('insertText')`).
  - `app/node_modules/@xterm/xterm/src/browser/Terminal.ts:1172-1190` (`_inputEvent` sends `ev.data` directly), `:343-344` (native paste event listeners), `app/node_modules/@xterm/xterm/src/browser/Clipboard.ts:13-26`, `:43-56` (normalization + bracketed paste).
- **Root cause:** The paste contribution was written for the composer only; no terminal branch exists, so the generic command path pastes through DOM `insertText` rather than `xterm.paste`.
- **Fix direction:** Add a terminal-focused paste contribution that reads clipboard text and calls `xterm.paste()`, or make the native paste event reach xterm for terminal focus.

### 4. Ctrl/Cmd+X is swallowed by the global Cut command and does nothing in the terminal

- **Severity:** major
- **Interaction scenario:** While a terminal is focused, Ctrl/Cmd+X triggers the global Theia Cut command. Its Electron branch reads `selectionStart`/`selectionEnd` from the active `HTMLTextAreaElement` (the xterm hidden textarea value is empty), so it does nothing; the keybinding registry still calls `preventDefault()` and `stopPropagation()`, so xterm never receives Ctrl+X (e.g. shell/emacs prefix or Ctrl+X behavior).
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:744-748` (global `ctrlcmd+x`), `:390-406` (Cut handler reads textarea selection).
  - `app/node_modules/@theia/core/lib/browser/keybinding.js:436-451` (matched command cancels event even if handler has nothing to do).
  - `app/node_modules/@xterm/xterm/src/browser/Terminal.ts:377-386` (xterm receives keydown only on its textarea, after Theia's capture listener).
- **Root cause:** No terminal-specific Cut passthrough or handler exists; global Cut treats xterm's helper textarea as an editable text field.
- **Fix direction:** Route terminal-focus Ctrl/Cmd+X to xterm (or block the global Cut binding while a terminal is focused).

### 5. Ctrl/Cmd+A is swallowed and selects the hidden xterm textarea instead of the terminal buffer or shell line

- **Severity:** major
- **Interaction scenario:** On Linux/Windows Ctrl+A (shell beginning-of-line) never reaches the shell; on macOS Cmd+A is intended to select all terminal text but `document.execCommand('selectAll')` targets the empty xterm textarea. The bundled `@theia/terminal` Select All command is also scoped to `terminalFocus`, which is false for Ark Code panes.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:776-777` (`ctrlcmd+a`), `:476-477` (`execute: () => document.execCommand('selectAll')`).
  - `app/node_modules/@theia/terminal/lib/browser/terminal-frontend-contribution.js:863-867` (terminal select-all with `when: 'terminalFocus'`), `:183-190` (context key only for Theia `TerminalWidget`).
  - `app/node_modules/@xterm/xterm/src/browser/Terminal.ts:1001-1082` (xterm key handling is reached only if Theia does not cancel).
- **Root cause:** Global Select All binding is not terminal-aware and the Ark Code terminal has no focus context for Theia's terminal command.
- **Fix direction:** Add a terminal-focus Select All command that calls `terminal.selectAll()`, or pass Ctrl/Cmd+A through to xterm when a terminal is focused.

### 6. Ctrl/Cmd+F is swallowed by Theia's Find command, which has an empty handler, and there is no terminal search UI

- **Severity:** major
- **Interaction scenario:** Pressing Ctrl/Cmd+F in a terminal does nothing visible (Electron), while Ctrl+F on Unix shells (forward character in readline) is blocked. `Core.find` is registered with `execute: () => { }`; the Ark Code terminal toolbar contains only Copy, Paste, and Fit (`app/packages/agents/src/ui/terminal/terminal-page.tsx:580-599`).
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:778-780` (global `ctrlcmd+f`), `:479-481` (empty `FIND` handler).
  - `app/node_modules/@theia/terminal/lib/browser/terminal-frontend-contribution.js:824-828` (Theia terminal find binding, inactive here due to `terminalFocus`).
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:580-599` (no terminal find action).
- **Root cause:** Global Find binding intercepts terminal keys without providing a terminal search feature.
- **Fix direction:** Either implement terminal search, or make Find a passthrough/unregistered while a terminal pane is focused.

### 7. Ctrl/Cmd+K starts a Theia multi-key chord and is swallowed with a "waiting for more keys" state

- **Severity:** major
- **Interaction scenario:** Ctrl+K on Windows/Linux (shell kill-line) or Cmd+K on macOS is a prefix of several Theia chords (`ctrlcmd+k s`, `ctrlcmd+k ctrlcmd+t`, `ctrlcmd+k enter`, `ctrlcmd+k ctrlcmd+p`, `ctrlcmd+k ctrlcmd+\`, and on Windows/Linux `ctrl+k ctrl+o`). The keybinding registry treats the first key as a partial match, cancels the event, and waits for the next key, so the shell never receives Ctrl+K and the status bar shows the waiting message.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/keybinding.js:551-561` (partial match cancels and shows status bar message).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:826-844` (`ctrlcmd+k s`, `ctrlcmd+k ctrlcmd+t`, `ctrlcmd+k shift+enter`).
  - `app/node_modules/@theia/editor-preview/lib/browser/editor-preview-contribution.js:47-51` (`ctrlcmd+k enter`).
  - `app/node_modules/@theia/editor/lib/browser/editor-contribution.js:151-163` (`ctrlcmd+k ctrlcmd+p`, `ctrlcmd+k ctrlcmd+\`).
  - `app/node_modules/@theia/workspace/lib/browser/workspace-frontend-contribution.js:200-204` (`ctrl+k ctrl+o` on non-macOS Electron).
  - `app/node_modules/@theia/terminal/lib/browser/terminal-frontend-contribution.js:804-807` (`ctrlcmd+k` clear terminal only when `terminalFocus`).
- **Root cause:** Global chord prefixes remain active in terminal focus and capture the first key; no terminal-focus context disables them.
- **Fix direction:** Exclude terminal focus from global chord matching (or register terminal-scoped passthrough for Ctrl/Cmd+K) so the shell gets the key.

### 8. Ctrl/Cmd+T is globally bound to "Go to Symbol in Workspace" in Electron

- **Severity:** major
- **Interaction scenario:** In Electron pressing Ctrl+T (Windows/Linux) or Cmd+T (macOS) in a terminal triggers Theia Monaco's workspace symbol quick input instead of reaching the shell; the command is always enabled because `MonacoLanguages.workspaceSymbolProviders` is initialized to an array.
- **Evidence:**
  - `app/node_modules/@theia/monaco/lib/browser/workspace-symbol-command.js:39-43` (`isEnabled` returns `workspaceSymbolProviders !== undefined`), `:57-61` (`ctrlcmd+t` in Electron, no `when`).
  - `app/node_modules/@theia/monaco/lib/browser/monaco-languages.js:35` (`this.workspaceSymbolProviders = []`).
  - `app/src-gen/frontend/index.js:104` (Monaco frontend module is loaded in the desktop IDE).
- **Root cause:** A global non-terminal-aware keybinding owns `ctrlcmd+t` in Electron.
- **Fix direction:** Scope the workspace symbol keybinding away from terminal focus or add a terminal-scoped binding that passes the key through.

### 9. Ctrl/Cmd+W conflicts with window-close and main-tab-close bindings; Windows Ctrl+W closes the whole window

- **Severity:** major
- **Interaction scenario:** On Windows, Ctrl+W is bound unconditionally to `ElectronCommands.CLOSE_WINDOW` and closes the window while the user may expect shell delete-word or terminal tab close. On macOS/Linux, Ctrl/Cmd+W is bound to `CLOSE_MAIN_TAB`, conditioned on the hidden Theia main widget being closable (`common-frontend-contribution.js:560-566`); when enabled, it closes the main area widget/tab instead of reaching the terminal. The separate document listener only sets `shouldPreventClose` for Ctrl/Cmd+W, it does not reinstate the terminal key.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/electron-browser/menu/electron-menu-contribution.js:258-260` (`CLOSE_WINDOW` command with no `isEnabled` guard), `:318-321` (`cmd+shift+w` on macOS, `ctrl+w` on Windows, `ctrl+q` on Linux).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:560-566` (`CLOSE_MAIN_TAB` enabled when main widget exists and is closable), `:798-801` (`ctrlcmd+w` on Electron non-Windows), `:873-882` (`registerCtrlWHandling` document keydown tracker).
- **Root cause:** Global window/tab shortcuts are active in terminal focus; no terminal-focus when-clause.
- **Fix direction:** Suppress window/main-tab close bindings while a terminal is focused (or give terminal Ctrl+W a scoped passthrough) and reconsider Ctrl+W on Windows.

### 10. Ctrl/Cmd+plus/minus/zero window zoom bindings intercept terminal keys

- **Severity:** major
- **Interaction scenario:** Ctrl/Cmd + `=`, `+` (numpad add), `-`, numpad subtract, and `0` trigger IDE zoom commands while a terminal is focused; they never reach programs that use these chords (e.g. terminal apps using Ctrl+-). On macOS, `ctrl+-` is additionally bound to Editor `GO_BACK`; note `cmd+-` is the Electron zoom binding.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/electron-browser/menu/electron-menu-contribution.js:261-289` (zoom commands), `:303-317` (`ctrlcmd+=`, `ctrlcmd+add`, `ctrlcmd+subtract`, `ctrlcmd+-`, `ctrlcmd+0`).
  - `app/node_modules/@theia/editor/lib/browser/editor-keybinding.js:25-31` (`ctrl+-` GO_BACK on macOS).
  - `app/node_modules/@theia/core/lib/browser/keybinding.js:528` (capture phase).
- **Root cause:** Window zoom shortcuts are global and lack a terminal-focus exclusion.
- **Fix direction:** Keep zoom shortcuts off terminal focus (or make them terminal-scoped passthroughs), while retaining an app-level zoom path for non-terminal focus.

### 11. Ctrl+Tab and Ctrl+Shift+Tab tab-switch bindings intercept terminal key combinations; plain Tab/Shift+Tab pass through

- **Severity:** minor
- **Interaction scenario:** Ctrl+Tab and Ctrl+Shift+Tab are globally registered for next/previous tab and enabled when `shell.currentTabBar` exists (`common-frontend-contribution.js:485-492`, `:786-795`). In terminal focus these combinations are consumed instead of reaching the shell. Plain Tab and Shift+Tab have no Theia keybinding, so xterm emits `HT`/`ESC[Z` (`Keyboard.ts:91-99`) and shell completion works.
- **Evidence:**
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:485-492`, `:786-795`.
  - `app/node_modules/@xterm/xterm/src/common/input/Keyboard.ts:91-99` (Tab/Shift+Tab handling).
- **Root cause:** The global tab switch bindings do not exclude terminal focus; Tab itself happens to be unbound.
- **Fix direction:** Add a terminal-focus when-clause to Ctrl+Tab/Ctrl+Shift+Tab or pass them through to xterm.

### 12. Electron native menu items use native roles for Cut/Copy/Paste/Select All, bypassing Theia commands and terminal contributions; no terminal-specific menu actions exist

- **Severity:** major
- **Interaction scenario:** Theia constructs the Electron application menu from the menu model (`electron-main-menu-factory.js`), and for `core.cut`, `core.copy`, `core.paste`, and `core.selectAll` it assigns the Electron native roles `cut`, `copy`, `paste`, `selectAll` and deletes `execute` (`:166-174`, `:185-210`). Native role behavior acts on the focused web contents (xterm textarea / DOM copy event), not on `AgentsTerminalCopyContribution` / `AgentsPasteContribution` or Theia's command handlers. There are no terminal-specific menu entries for terminal copy selection, paste into terminal, new terminal tab, close terminal tab, clear, etc.; the Edit menu only has generic Cut/Copy/Paste/Copy Path (`common-frontend-contribution.js:254-277`). On non-macOS the window menu bar is hidden (`theia-electron-window.js:51-52`) but the menu is still set on the BrowserWindow (`electron-api-main.js:49-64`); whether its accelerators fire before renderer keybindings depends on Electron/Chromium runtime behavior (Assumption A).
- **Evidence:**
  - `app/node_modules/@theia/core/lib/electron-browser/menu/electron-main-menu-factory.js:146-174` (accelerator from `AcceleratorSource`, role assignment deletes execute), `:185-210` (`roleFor` mapping).
  - `app/node_modules/@theia/core/lib/electron-main/electron-api-main.js:49-64` (`Menu.buildFromTemplate`, `setApplicationMenu` on macOS, `setMenu` on other platforms).
  - `app/node_modules/@theia/core/lib/electron-main/theia-electron-window.js:50-52` (`setMenuBarVisibility(false)`).
  - `app/node_modules/@theia/core/lib/browser/menu/action-menu-node.js:70-81` (accelerator derived from keybinding registry).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:254-277` (Edit menu entries).
  - `app/packages/agents/src/electron-browser/terminal-app.tsx:20-25` (TerminalApp is an AppContribution; no menu contribution).
- **Root cause:** Native roles override command-level terminal handling, and the terminal feature has no menu contribution.
- **Fix direction:** Make menu items execute terminal-aware commands (or provide explicit terminal menu actions) and avoid native role shortcuts when a terminal is focused.

### 13. Electron clipboard access is split between renderer `navigator.clipboard` and main-process Electron clipboard; terminal copy/paste uses the former with no fallback

- **Severity:** major
- **Interaction scenario:** Terminal pane Copy/Paste and `AgentsTerminalCopyContribution`'s macOS copy call `navigator.clipboard.writeText/readText` (`terminal-client.ts:221`, `:243`). Theia's generic copy/paste commands and the shared platform `copyText` use `ClipboardService`, which in Electron is `ElectronClipboardService` and goes through synchronous/asynchronous preload IPC to the main-process `electron.clipboard` (`electron-clipboard-service.js:28-33`, `preload.js:205-210`, `electron-api-main.js:195-200`). Thus the terminal has two different clipboard owners/paths; if `navigator.clipboard` rejects, the terminal only displays an error notice and never falls back to the main-process clipboard path.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:214-229`, `:237-254`.
  - `app/packages/agents-web/src/terminal-client.ts:96-118`.
  - `app/node_modules/@theia/core/lib/electron-browser/electron-clipboard-service.js:28-33`.
  - `app/node_modules/@theia/core/lib/electron-browser/preload.js:205-210`, `:238`.
  - `app/node_modules/@theia/core/lib/electron-main/electron-api-main.js:195-200`.
  - `app/node_modules/@theia/core/lib/electron-browser/window/electron-window-module.js:46` (`ClipboardService` bound to `ElectronClipboardService`).
  - `app/packages/agents/src/ui/platform.ts:17-19` ("Shared components never touch ... clipboard ... directly") and `app/packages/agents/src/electron-browser/agents-platform.ts:109-111` (`copyText` via `ClipboardService`).
- **Root cause:** The terminal client bypasses the shared platform abstraction and Electron clipboard bridge, while the generic Theia command path uses the bridge.
- **Fix direction:** Route terminal clipboard operations through the platform/ClipboardService abstraction (or a dedicated terminal bridge) and use a consistent Electron/browser backend with fallback.

### 14. Clipboard permission and secure-context obstacles have no explicit handling; failures are only shown as notices

- **Severity:** minor
- **Interaction scenario:** On the Web client `navigator.clipboard` is only available in secure contexts and may require permissions/user activation; on Electron the page is loaded from a local file URL and clipboard permission behavior is runtime-dependent. The app registers no clipboard permission request/check handler in the inspected main-process code. The terminal catches failures and displays notices (`"Cannot copy terminal selection: ..."` / `"Cannot read the clipboard: ..."`) with no alternative copy/paste path except asking the user to use the toolbar or browser menu.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:220-228`, `:242-252`.
  - `app/packages/agents-web/src/terminal-client.ts:99-104`, `:109-117`.
  - `app/node_modules/@theia/core/lib/electron-main/electron-main-application.js:385-395` (window preferences, no permission handler); `electron-api-main.js:195-200` (clipboard IPC has no permission gate).
  - No `setPermissionRequestHandler` / `setPermissionCheckHandler` / clipboard permission entries found in the inspected Ark Code packages or Theia Electron main source.
- **Root cause:** Clipboard calls are made directly from the renderer without a capability check, permission request, or main-process fallback.
- **Fix direction:** Prefer the main-process clipboard bridge in Electron; in Web, detect/clipboard capability and use a user-driven fallback/notice with clear requirements.

### 15. Composer paste depends on deprecated `document.execCommand('paste')` and the `enableDeprecatedPaste` flag; the text fallback drops non-text content

- **Severity:** minor
- **Interaction scenario:** `AgentsPasteContribution` calls `document.execCommand('paste')` first for composer paste; the Electron window enables this only through `enableDeprecatedPaste: true`. If that flag is removed or the command fails, the fallback reads only clipboard text and inserts it with `execCommand('insertText')`, losing image/file paste. This is adjacent to terminal clipboard integration because the same global paste command is used for both composer and terminal focus.
- **Evidence:**
  - `app/packages/agents/src/electron-browser/agents-paste-contribution.ts:33-60`.
  - `app/node_modules/@theia/core/lib/electron-main/electron-main-application.js:385-395` (`enableDeprecatedPaste: true`).
  - `app/node_modules/@theia/core/lib/browser/common-frontend-contribution.js:433-445` (text-only fallback for paste).
- **Root cause:** Clipboard integration relies on a deprecated Chromium command and a custom Electron flag; text fallback does not preserve non-text clipboard payloads.
- **Fix direction:** Replace deprecated paste execution with explicit clipboard/event handling and keep a media-aware paste path for the composer.

### 16. PTY output history (`chunks`) is unbounded and grows for the entire terminal lifetime

- **Severity:** major
- **Interaction scenario:** A long-lived terminal or a command emitting large output (build logs, `yes`, streaming tools) continuously appends every `onData` chunk to `handle.chunks`; no cap, trim, or removal occurs even after all clients have consumed it or after the shell exits. Reconnecting (`ready` replay) joins the entire retained suffix into one string and sends it in one JSON frame. Memory use in the agent-service grows with total session output; exited non-temporary terminals keep their buffers until closed.
- **Evidence:**
  - `app/packages/agent-service/src/terminal.ts:78-82` (`handle.chunks.push`, `handle.offset += data.length`), `:117-118` (replay joins full suffix), `:163` (chunks cleared only on release), `:53-55` (list includes exited handles), `:19-27` (`chunks` stored per handle).
- **Root cause:** Output replay buffer is only cleared when the terminal handle is released; no retention bound or trimming policy exists.
- **Fix direction:** Bound retained output (ring buffer or offset-based cache) and cap replay frame size; trim consumed history and consider clearing chunks for exited terminals.

### 17. No backpressure or flow control on PTY output, WebSocket delivery, or client input

- **Severity:** major
- **Interaction scenario:** `onData` synchronously appends chunks and calls `socket.send(JSON.stringify(...))` for every subscriber without checking `socket.bufferedAmount`; `send` only catches synchronous exceptions. Input messages write directly to `handle.process.write`; Electron clients send each xterm `onData` payload via a separate async RPC (`writeTerminal`), and Web clients send via WebSocket without a queue. A slow client or high-output command can accumulate memory in the ws send buffer, in `chunks`, and in frontend frame handling, while there is no pausing/resuming or flow-control protocol.
- **Evidence:**
  - `app/packages/agent-service/src/terminal.ts:34-38` (`send` checks only readyState and catches send exception), `:78-82` (per-chunk broadcast), `:120-124` (`process.write` directly from message handler).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:200-211` (per-input RPC call, no queue), `:332-340` (resize promise ignored).
  - `app/packages/agents-web/src/terminal-client.ts:87-94` (direct socket send), `:161-165` (fit send).
  - `app/node_modules/@xterm/xterm/lib/xterm.js:1` (`WriteBuffer.write` throws when pending data exceeds 50 MB: "write data discarded, use flow control to avoid losing data").
- **Root cause:** The service has no bounded queue or credit mechanism for PTY output/input, and ws buffering is delegated to unbounded Node memory.
- **Fix direction:** Add output retention/backpressure limits (pause/resume or bounded queue), check `bufferedAmount`, and coalesce/acknowledge client input and resize messages.

### 18. Resize messages can be lost or diverged; Electron ignores failed sends and does not retry, and attach does not reset size state

- **Severity:** major
- **Interaction scenario:** In Electron, `TerminalClient.fit()` sets `this.lastSize = size` **before** calling the async `resizeTerminal` RPC and discards rejection (`() => undefined`). `TerminalStream.resize()` ignores the boolean result of `send()` and still updates its cached `terminalValue` cols/rows. If the stream socket is not open (or the RPC races a reattach), the resize is not delivered to the PTY, but the client believes the size was applied and will not resend until the terminal size changes again. `TerminalClient.attach()` never resets `lastSize` (unlike Web `connect()`, which sets `lastSize = ""`), and `ready` is not set to false at the start of attach, so input/resize can be attempted while reattaching. On Web, `fit()` calls `this.socket!.send(...)` without a try/catch after checking `canInput()`; a close between check and send throws. Initial PTY dimensions default to 100x30 before the first client fit (`terminal.ts:58-65`), so the shell starts with a temporary size and reflows after attach.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:95`, `:196-198`, `:332-340`, `:365-384`.
  - `app/packages/agents/src/backend/agent-service/terminal-stream.ts:106-114` (`resize` ignores `send` return; updates terminalValue), `:121-128` (`send` returns false if not open).
  - `app/packages/agents-web/src/terminal-client.ts:161-165` (unguarded send), `:189-193` (resets `lastSize = ""` on connect).
  - `app/packages/agent-service/src/terminal.ts:58-65` (default 100x30), `:125-129` (resize handler updates info even when exited).
- **Root cause:** Resize has no acknowledgment or retry semantics, clients update optimistic state before delivery, and the server updates cached dimensions even when the WebSocket send fails. Initial size is a hard-coded fallback.
- **Fix direction:** Only update `lastSize`/terminal info after successful delivery, retry or resend resize on attach/reconnect, validate socket availability before send, and consider creating PTYs at the requesting client size or signaling a resize after ready.

### 19. Electron treats any terminal WebSocket close as a remote terminal close, removes the tab, and leaves the host PTY orphaned; backend connection loss clears all terminal streams

- **Severity:** blocker (core session/reconnect behavior)
- **Interaction scenario:** If the agent-service connection or terminal WebSocket drops (network hiccup, agent-service restart, service watchdog), `TerminalStream`'s socket `close` handler emits a `terminal` `closed` frame. On the Ark Code Electron frontend, `AgentsBackendService.handleConnectionLoss` additionally closes every terminal stream, emits `closed` for each terminal, and clears the terminal map; `reopenSessions()` later reopens Sessions only. `TerminalClient.handleFrame` marks `remotelyClosed = true`, sets connection `closed`, and invokes `onClosed`; `TerminalPage` maps `onClosed` to `removeTab`, removing the tab. The host `TerminalService` handle and PTY remain alive (only `close`/workspace delete/service shutdown calls `release`), so the shell continues running with no UI tab. Once `remotelyClosed` is true, `TerminalClient.retry()` returns immediately, so the status-bar Retry cannot recover the pane.
- **Evidence:**
  - `app/packages/agents/src/backend/agent-service/terminal-stream.ts:87-95` (socket close emits `closed`).
  - `app/packages/agents/src/backend/agents-backend-service.ts:873-888` (`handleConnectionLoss` closes all terminal streams, emits `closed`, clears map), `:890-914` (`reopenSessions` only reopens sessions), `:586-613` (terminal RPC methods), `:1247-1253` (`terminalStream` map).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:293-301` (`remotelyClosed`, `onClosed`), `:357-363` (`retry` returns if remotelyClosed).
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:267-291` (`removeTab`), `:637` (`onClosed={removeTab}`).
  - `app/packages/agent-service/src/terminal.ts:149-164` (only explicit `release` kills the process), `:166-174` (`closeWorkspace`/`dispose`).
- **Root cause:** Transport disconnection is conflated with host-side terminal closure; terminal streams are not retained/reopened across loss like sessions, and UI tab state is driven by a terminal `closed` frame that is also emitted for transport close.
- **Fix direction:** Distinguish transport disconnect from explicit terminal close; keep UI tabs and terminal stream identity across reconnect; reopen/reattach terminals on reconnect and only emit `closed`/remove tabs for explicit host close or exit policy.

### 20. Electron terminal client has no automatic reconnect/backoff (unlike Web), and Retry is disabled after `remotelyClosed`

- **Severity:** major
- **Interaction scenario:** On Electron, an `attachTerminal` failure sets `connection: 'disconnected'`; there is no close/backoff retry logic for the terminal RPC path, and a `closed` frame sets `remotelyClosed` so Retry becomes a no-op (see finding 19). On Web, `connect()` schedules exponential backoff on `onclose` (`500 * 2^retries` capped at 10s), retries on `online`, treats code 1008 as a manual-retry disconnected state, and resets `lastSize` on each connect.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:358-384` (plain attach and disconnected state; no retry timer/onclose loop), `:293-299` (`remotelyClosed`).
  - `app/packages/agents-web/src/terminal-client.ts:53-56` (`online` listener), `:168-175` (`retry`), `:189-193` (`connect` resets state/lastSize), `:234-243` (onclose backoff and 1008 handling).
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:611-617` (Retry button rendered unconditionally in Electron; Web only renders it when disconnected/reconnecting at `app/packages/agents-web/src/components/Terminal.tsx:198`, `:219`).
- **Root cause:** The two clients implement different reconnection protocols; Electron relies on the Theia RPC layer and treats terminal stream closed as final, whereas Web owns its WebSocket lifecycle and retries automatically.
- **Fix direction:** Add equivalent reconnect/backoff and attach retry to the Electron terminal client, keep Retry enabled until an explicit host closure, and align connection state transitions between clients.

### 21. Backend terminal `error` frames become fatal connection closures in Electron and their notice text is not shown; Web keeps the socket and shows the message

- **Severity:** major
- **Interaction scenario:** Any error frame from the agent-service terminal WebSocket (invalid message, invalid dimensions/resize, shell/PTY error surfaced as error) is handled by `TerminalStream.handleMessage`: it emits a `notice` frame, clears `terminalValue`, emits `terminal` `closed`, and closes the socket. In the Electron UI `TerminalClient.handleFrame` only handles frames with `type === 'terminal'`; the `notice` frame is ignored by `TerminalPage`, and the tab is removed because of the `closed` frame. In Web, a payload `type === 'error'` sets `state.message` and leaves the socket open. The server's message handler catches all errors, including resize failures while a PTY is exiting, and sends an `error` frame without closing the server socket (`terminal.ts:120-131`); Electron escalates that to a close.
- **Evidence:**
  - `app/packages/agents/src/backend/agent-service/terminal-stream.ts:174-181` (error emits notice + closed + closeSocket).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:283-301` (ignores non-`terminal` frames).
  - `app/packages/agents-web/src/terminal-client.ts:221-222` (error updates message, no close).
  - `app/packages/agent-service/src/terminal.ts:120-131` (catches errors and sends error frame), `app/packages/agent-service/src/index.ts:641-647` (connect/unknown terminal sends error then closes 1008).
- **Root cause:** Error frames are treated as fatal stream termination in the Electron bridge, and the corresponding notice frame is not routed to the terminal pane UI; resize/input error handling can trigger this path during normal exit races.
- **Fix direction:** Separate recoverable protocol errors from fatal stream errors, surface terminal error notices in the pane, and only close the stream for terminal/connection termination.

### 22. TerminalStream ready timeout rejects the caller but leaves the WebSocket subscribed

- **Severity:** minor
- **Interaction scenario:** If the agent-service accepts the terminal WebSocket but never sends `ready` within 15 seconds, the timeout rejects the attach promise and clears `readyWaiter`, but does not close the socket or detach from `handle.subscriptions`. Later output frames still arrive and are processed; the caller sees a disconnected failure and may retry, which closes the old socket only on the next attach.
- **Evidence:**
  - `app/packages/agents/src/backend/agent-service/terminal-stream.ts:61-66` (timeout rejects waiter only), `:87-95` (close handler), `:130-152` (`ready` handler only resolves if waiter exists).
  - `app/packages/agent-service/src/terminal.ts:138-141` (subscription registered on connect).
- **Root cause:** Timeout path does not call `closeSocket()` or clean up the subscription.
- **Fix direction:** On ready timeout, call `closeSocket()` and reject; ensure retries replace the socket cleanly.

### 23. Electron `TerminalClient.dispose()` does not detach the backend terminal stream when the Terminal app unmounts

- **Severity:** minor (resource/behavior issue)
- **Interaction scenario:** The React shell unmounts the app tree when another app becomes current (`AgentsAppV2` comment at `agents-app-v2.tsx:83-86`). `TerminalPage` disposes each `TerminalClient` (`terminal-page.tsx:142-159`), but `TerminalClient.dispose()` only disposes xterm/listeners locally and never calls a close/detach RPC. The backend `TerminalStream` remains in the `terminals` map with its WebSocket subscribed to the host PTY, continuing to receive/output frames; a later remount reuses the stream and closes the old socket on attach. While unmounted, frames are emitted to the frontend RPC with no active pane.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:142-159` (client creation/cleanup).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:386-395` (`dispose` no RPC).
  - `app/packages/agents/src/backend/agents-backend-service.ts:586-588`, `:1247-1253` (`terminalStream` persists in map).
  - `app/packages/agents/src/backend/agent-service/terminal-stream.ts:49-53` (new attach closes old socket).
  - Web contrast: `app/packages/agents-web/src/terminal-client.ts:246-253` closes its WebSocket on dispose.
- **Root cause:** The Electron client has no detach lifecycle and relies on reattach to replace the backend stream; dispose does not release the backend subscription.
- **Fix direction:** Add a detach RPC or close the terminal stream on dispose when the pane is intentionally unmounted, while preserving host terminals for reattach.

### 24. Electron workspace switch leaves terminal tabs stale because backend streams are cleared without UI resync and host terminals are not closed

- **Severity:** major
- **Interaction scenario:** `TerminalShell` calls `props.service.selectWorkspace(path)` when the Theia workspace folder changes (`terminal-app.tsx:78-94`). `AgentsBackendService.bindWorkspace` closes and clears all terminal streams when the workspace changes (`agents-backend-service.ts:1206-1218`) but does not close the host workspace's terminals and does not emit terminal state to the page. `TerminalPage` loads the workspace path and terminal list only in a mount-time effect (`terminal-page.tsx:345-369`); it has no workspace-change dependency, so old tab IDs remain on screen. Subsequent input/resize calls reject with "not attached", and Retry attaches the old terminal ID against the new workspace (404).
- **Evidence:**
  - `app/packages/agents/src/electron-browser/terminal-app.tsx:78-94`.
  - `app/packages/agents/src/backend/agents-backend-service.ts:1206-1218` (stream close/clear without host close or notification).
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:345-369` (mount effect deps), `:314-343` (`listTerminals`).
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:200-211`, `:377-383`.
- **Root cause:** Workspace rebinding resets the backend terminal stream map, while the Electron terminal page does not observe workspace changes or reload its tab list; host terminals stay alive per workspace by design.
- **Fix direction:** Bind terminal UI state to the workspace ID and resync/reload tabs on workspace change; either reattach to host terminals of the new workspace or explicitly close/detach old streams.

### 25. PTY termination uses default SIGHUP with no graceful signal path or exit-signal reporting

- **Severity:** minor
- **Interaction scenario:** Ctrl+C is implemented as writing byte `0x03` to the PTY, not as a POSIX signal call (`terminal.ts` / `terminal-client.ts:232-235`). Closing a terminal calls `handle.process.kill()` with no signal argument; node-pty defaults to `SIGHUP` on Unix (`unixTerminal.js:226-230`, typings `node-pty.d.ts:182-188`). The service has no SIGINT/SIGTERM forwarding or graceful shutdown/wait; `release` deletes the handle and disposes listeners immediately, and `onExit` destructures only `{ exitCode }` even though node-pty exposes `{ exitCode, signal? }`. There is no UI display of a terminating signal.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:232-235`.
  - `app/packages/agent-service/src/terminal.ts:83-88` (`onExit` only `exitCode`), `:149-164` (`release` calls `process.kill()` and clears listeners/chunks immediately).
  - `app/node_modules/node-pty/lib/unixTerminal.js:226-230`; `app/node_modules/node-pty/typings/node-pty.d.ts:156`, `:182-188`.
- **Root cause:** Signal policy is minimal; no explicit signal ladder or exit-signal metadata.
- **Fix direction:** Implement a defined termination sequence (e.g. SIGHUP/SIGTERM after timeout), record `signal` from `onExit`, and keep exit information if needed for the UI.

### 26. Automatic shell selection ignores executable names on PATH for the non-Windows fallback and has no cmd.exe fallback on Windows

- **Severity:** minor/major
- **Interaction scenario:** On non-Windows `auto` uses `$SHELL` only if it is an absolute executable, otherwise calls `find([platform === "darwin" ? "/bin/zsh" : "/bin/bash"])`. Unlike the explicit `bash` profile (`["bash", "/bin/bash"]`), the auto fallback never searches `PATH`; on systems where bash/zsh is installed outside `/bin` (e.g. NixOS) and `$SHELL` is unset, `auto` reports unavailable even though a profile is discovered. On Windows `auto` chooses only `pwsh` or `powershell`; there is no `cmd.exe` fallback when neither PowerShell binary is found.
- **Evidence:**
  - `app/packages/agent-service/src/terminal-shells.ts:55-73` (profiles and `auto` resolution), especially `:65` and `:67-70`.
  - `app/packages/agent-service/src/terminal-shells.ts:111` (`Terminal shell is unavailable`).
- **Root cause:** Auto fallback candidate list lacks bare executable names for `find` PATH lookup and lacks `cmd.exe`.
- **Fix direction:** Use the profile discovery results (`bash`/`zsh`/`cmd`) for auto fallback and search PATH consistently.

### 27. Synchronous `locale -a` runs during terminal creation and settings save, blocking the agent-service event loop

- **Severity:** minor
- **Problem scenario:** Every `resolveTerminalShell` call (each new terminal creation, and settings save validation) calls `terminalEnvironment`, which runs `execFileSync("locale", ["-a"], { timeout: 2000 })` unless `availableLocales` is supplied. The synchronous child process can block the Node event loop for up to 2 seconds, delaying terminal creation and all concurrent session traffic.
- **Evidence:**
  - `app/packages/agent-service/src/terminal-shells.ts:75-82` (`execFileSync`), `:97-101` (`resolveTerminalShell` calls it).
  - `app/packages/agent-service/src/terminal.ts:62` (create resolves shell), `app/packages/agent-service/src/config.ts:533-536` (save validates shell).
- **Root cause:** Locale discovery is performed synchronously on the hot path without caching.
- **Fix direction:** Cache locale discovery asynchronously at service start, or make shell resolution asynchronous/cached.

### 28. PowerShell UTF-8 initialization arguments are appended after user arguments, so user `-Command`/flags can conflict

- **Severity:** minor
- **Interaction scenario:** For `pwsh`/`powershell` the service builds `args = [...selected.args, ...settings.args]` and then unconditionally pushes `-NoExit -Command "<UTF8 setup>"`. A user-provided `-Command` (or other PowerShell command-line option) in the settings JSON is therefore followed by a second `-Command`; PowerShell command-line semantics can make the appended UTF-8 setup override or conflict with the user's command, or cause a startup failure. There is no validation preventing interactive options in additional arguments.
- **Evidence:**
  - `app/packages/agent-service/src/terminal-shells.ts:112-113`.
  - `app/packages/agents/src/ui/terminal/terminal-settings.tsx:201-209` (user additional arguments are arbitrary JSON strings).
- **Root cause:** Service appends mandatory UTF-8 startup arguments after arbitrary user arguments without conflict detection or ordering policy.
- **Fix direction:** Put service-managed options before user arguments (or reject incompatible options) and document the argument ordering.

### 29. Terminal panes do not reliably receive keyboard focus when switching tabs or apps; both clients only focus when `document.activeElement === document.body`

- **Severity:** minor/major
- **Interaction scenario:** Switching terminal tabs (clicking a sidebar/tab button), switching apps, or clicking the Copy toolbar button leaves focus on the clicked button; `setActive(true)` calls `terminal.focus()` only when the active element is `document.body`. Typing immediately after tab/app switch therefore goes to the focused button or is intercepted by Theia keybindings rather than entering the shell. Both Electron and Web clients have the same condition.
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:256-267`.
  - `app/packages/agents-web/src/terminal-client.ts:120-127`.
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:161-163` (setActive on active prop change), `app/packages/agents-web/src/components/Terminal.tsx:43`.
- **Root cause:** Focus transfer is conditional on `body` focus and toolbar/tab buttons are focusable without returning focus to xterm.
- **Fix direction:** When a terminal tab becomes active or the app becomes current, focus the active pane's xterm textarea (unless another editable input intentionally owns focus), and refocus after copy.

### 30. Electron Retry button is always available even when connected, forcing a re-attach and resetting connection state

- **Severity:** minor
- **Interaction scenario:** The Electron terminal status bar always renders `Retry` (`terminal-page.tsx:611-617`); clicking it calls `client.retry()` even while connected, which calls `attach()` again, updates connection to `connecting`, and may replay buffered output/duplicate work. Web renders Retry only when `selectedState.connection` is `disconnected` or `reconnecting` (`app/packages/agents-web/src/components/Terminal.tsx:198`, `:219`).
- **Evidence:**
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:601-617`.
  - `app/packages/agents/src/ui/terminal/terminal-client.ts:358-363`.
  - `app/packages/agents-web/src/components/Terminal.tsx:198`, `:219`.
- **Root cause:** Status bar Retry was implemented as an always-visible action without connection-state gating.
- **Fix direction:** Show/enable Retry only for disconnected/reconnecting states (or confirm before reattaching a live stream).

### 31. Agent-service terminal state is in-memory only; service restart loses all terminal tabs and scrollback, and clients recreate a new terminal on an empty list

- **Severity:** minor
- **Interaction scenario:** `TerminalService.handles` and `nextTitle` exist only in process memory; there is no persistence/session restore for PTYs. On agent-service shutdown `terminals.dispose()` kills all PTYs and clears nextTitle. After restart, `listTerminals` returns empty; Electron `syncTabs` auto-creates a new terminal once per frontend page mount (`autoCreatedWorkspaces`), and Web creates a new tab on first load with an empty list. Existing tab IDs stored in UI storage cannot be found; terminal scrollback is lost.
- **Evidence:**
  - `app/packages/agent-service/src/terminal.ts:40-42` (maps), `:166-174` (`closeWorkspace`/`dispose`), `app/packages/agent-service/src/index.ts:736` (`terminals.dispose()` on shutdown).
  - `app/packages/agents/src/ui/terminal/terminal-page.tsx:314-325` (empty list auto-create).
  - `app/packages/agents-web/src/components/Terminal.tsx:124-146` (`syncTabs` and first-load create).
- **Root cause:** PTYs are process-scoped and not persisted; clients only have a fresh-list auto-create path, not a host restart recovery path.
- **Fix direction:** Document or implement explicit host restart behavior (terminal persistence/reconnect tokens or a clear "terminals closed on service restart" notice) and avoid silently treating empty list after service loss as first-run creation.

### 32. Temporary terminal lifecycle has a small race between `create()` and setting `temporary = true`

- **Severity:** minor
- **Interaction scenario:** `openTemporary` creates the PTY and adds listeners first, then sets `handle.temporary = true` and calls `connect`. If the shell exits between `create()` and setting the flag, the `onExit` callback observes `temporary === false` and does not release the handle; cleanup then waits for the socket close handler. Also, `/ws/terminal/:workspaceId` buffers early input messages while preferences load and only replays them if the socket is still open.
- **Evidence:**
  - `app/packages/agent-service/src/terminal.ts:176-188` (`openTemporary` sets temporary after `create`), `:78-88` (`create` listeners and `onExit` check).
  - `app/packages/agent-service/src/index.ts:624-639` (pending input buffer and preferences load).
- **Root cause:** Temporary flag is established after process spawn, and the temporary route buffers messages around asynchronous preference loading.
- **Fix direction:** Pass the temporary flag at creation time (or release immediately if already exited), and make the pending input replay/cleanup path robust to early socket close.

---

## Shortcut matrix (desktop Electron terminal vs Web terminal)

`ctrlcmd` in Theia means Ctrl on Windows/Linux and Cmd on macOS.

| Shortcut | Theia registration found (file:line) | Desktop Electron terminal behavior | Web terminal behavior |
|---|---|---|---|
| Cmd/Ctrl+C | `common-frontend-contribution.js:750-754`; copy contribution `agents-terminal-copy-contribution.ts:19-32`; terminal-scoped `@theia/terminal` binding `:819-823` inactive because `terminalFocus` false (`:183-190`) | Capture-phase Theia binding matches always; `AgentsTerminalCopyContribution` runs only if xterm textarea is exact activeElement: macOS copies; Windows/Linux sends `\x03` interrupt even with selection. Native menu role `copy` (`electron-main-menu-factory.js:197-199`) may bypass this (Assumption A). | No Theia; `handleKey` (`agents-web/src/terminal-client.ts:71-81`) copies for Cmd+C and Ctrl+Shift+C; Ctrl+C reaches xterm and emits ETX. |
| Cmd/Ctrl+V | `common-frontend-contribution.js:756-760` (registered when `supportPaste`, effectively Electron-only `:70-77`); core paste handler `:433-445`; `AgentsPasteContribution` composer-only `:22-26` | Theia captures; `AgentsPasteContribution` disabled; core paste handler reads Electron clipboard via `ClipboardService` and runs `execCommand('insertText')` on hidden textarea, bypassing `xterm.paste` normalization/bracketed paste. Native menu role `paste` may invoke native paste event (Assumption A). | No Theia; native browser `paste` event reaches xterm's `paste` listeners (`Terminal.ts:342-344`, `Clipboard.ts:43-56`); toolbar Paste uses `navigator.clipboard.readText()` + `xterm.paste()` (`terminal-client.ts:107-118`). |
| Cmd/Ctrl+X | `common-frontend-contribution.js:744-748`; Cut handler `:390-406` | Theia captures; Cut reads empty xterm textarea selection and does nothing; xterm never sees key. Native menu role `cut` (`electron-main-menu-factory.js:194-196`). | No Theia; xterm/browser receives key (Ctrl+X in xterm keyboard handling; Cmd+X no xterm cut listener). |
| Cmd/Ctrl+A | `common-frontend-contribution.js:776-777`; SELECT_ALL handler `:476-477`; terminal-scoped `@theia/terminal` `:863-867` inactive | Theia captures; `document.execCommand('selectAll')` targets hidden xterm textarea; terminal select-all and shell Ctrl+A do not work. | No Theia; xterm receives key. |
| Cmd/Ctrl+F | `common-frontend-contribution.js:778-780`; empty FIND handler `:479-481`; terminal-scoped `:824-828` inactive | Theia captures; command is enabled and has empty execute; no terminal search UI; shell Ctrl+F blocked. | No Theia; xterm receives key. |
| Cmd/Ctrl+K | `common-frontend-contribution.js:826-844`; editor-preview `:47-51`; editor `:151-163`; workspace `:200-204`; terminal clear scoped `@theia/terminal:804-807` inactive | Theia partial-match path (`keybinding.js:551-561`) cancels event and waits for next chord key; Ctrl+K/Cmd+K never reaches shell. | No Theia; xterm receives key (no chord handling). |
| Cmd/Ctrl+W | `common-frontend-contribution.js:560-566`, `:798-801`; `electron-menu-contribution.js:258-260`, `:318-321` | Windows: Ctrl+W triggers unconditional `CLOSE_WINDOW`. macOS/Linux: `ctrlcmd+w` triggers `CLOSE_MAIN_TAB` only when hidden main widget is closable; otherwise it propagates to xterm. Native menu close role/window menu also exists. | Browser default (no app handler); Web app does not register a W shortcut. |
| Cmd/Ctrl+T | `workspace-symbol-command.js:39-43`, `:57-61`; `monaco-languages.js:35`; loaded at `src-gen/frontend/index.js:104` | Theia captures and opens workspace symbol quick input (`quickInputService.open('#')`); shell Ctrl+T blocked. | Browser default (no app handler). |
| Cmd/Ctrl+D | No global active registration found. `@theia/terminal` only has `ctrlcmd+alt+d` at `common-frontend-contribution.js:790-791` and terminal-scoped Ctrl+A..Z passthroughs inactive (`terminal-frontend-contribution.js:750-756`). | Passes to xterm; Ctrl+D reaches shell (EOF) on Unix. (Monaco default editor keybindings with editor-focus when-clauses not applicable while terminal textarea is focused; assumption.) | Passes to xterm. |
| Cmd/Ctrl+L | Only `notebook-actions-contribution.js:292-294` (`ctrlcmd+l`, `when: NOTEBOOK_EDITOR_FOCUSED`); no global Ark Code/Theia core binding found. | Passes to xterm; Ctrl+L reaches shell clear screen on Unix. | Passes to xterm. |
| Cmd/Ctrl+plus/minus/0 | `electron-menu-contribution.js:303-317`; `editor-keybinding.js:25-31` (`ctrl+-` GO_BACK on macOS) | Theia intercepts zoom/GO_BACK; shell does not receive key. | Browser zoom default (no app binding). |
| Tab / Shift+Tab | No plain Tab/Shift+Tab Theia binding found; `common-frontend-contribution.js:786-795` only `ctrl+tab` / `ctrl+shift+tab` | Plain Tab/Shift+Tab pass to xterm (`Keyboard.ts:91-99` emits `HT` / `ESC[Z`); Ctrl+Tab/Ctrl+Shift+Tab are intercepted when tab bar exists (finding 11). | Passes to xterm. |

---

## Capabilities verified as working correctly

1. **PTY creation lifecycle and validation:** `TerminalService.create()` validates dimensions (integers, cols ≥ 2, rows ≥ 1, defaults 100x30), resolves the shell, catches `pty.spawn` failures and returns a 500 error with details, creates a UUID/title, registers `onData` and `onExit`, and filters temporary terminals from `list()` (`app/packages/agent-service/src/terminal.ts:28-33`, `:53-97`). The startup path repairs the node-pty POSIX `spawn-helper` execute bit and logs repaired helpers (`app/packages/agent-service/src/terminal.ts:47-50`; `app/packages/agent-service/src/node-pty-spawn-helper.ts:38-68`).
2. **Shell/environment resolution:** Settings validation rejects unknown shells, null bytes, non-string args/env, missing custom executable, relative custom paths, non-executable custom paths, and Windows custom paths without `.exe`/`.com` (`app/packages/agent-service/src/terminal-shells.ts:12-20`, `:103-111`). Discovery resolves bash/zsh/fish/PowerShell/Git Bash/WSL profiles and auto selection (`:36-73`). `terminalEnvironment` copies string inherited env, repairs non-UTF-8/missing locale on non-Windows with `LANG`/`LC_CTYPE` and conditional `LC_ALL`, then appends `TERM=xterm-256color`, `COLORTERM=truecolor`, and finally user env overrides (`:75-95`). PowerShell profiles append UTF-8 console initialization (`:113`). PTY spawn also sets `name: "xterm-256color"` and workspace `cwd` (`terminal.ts:65`). Settings save validates the shell can resolve before persisting (`app/packages/agent-service/src/config.ts:533-538`), and profile discovery in the settings API uses the saved terminal env (`app/packages/agent-service/src/index.ts:425-429`).
3. **Exit and close propagation:** `onExit` sets `status: "exited"`, stores `exitCode`, broadcasts `exit` to subscribers, and releases temporary handles (`terminal.ts:83-88`); clients update status and exit code (`agents/src/ui/terminal/terminal-client.ts:289-292`, `agents-web/src/terminal-client.ts:211-214`). Explicit close/workspace close/service dispose release handles, send `closed`, close sockets, kill running processes, and clear chunks (`terminal.ts:145-174`). Heartbeat ping/pong terminates dead terminal sockets after 15s (`app/packages/agent-service/src/websocket-heartbeat.ts:6-25`; routes use `startHeartbeat` at `index.ts:625`, `:642`).
4. **Offset replay/reconnect protocol:** The service stores UTF-16 chunk start offsets, validates requested offset (numeric non-negative integer ≤ current offset), binary-searches the first chunk at/after the offset, sends a `ready` snapshot with suffix data and total offset, and rejects invalid offsets with an error plus close code 1008 (`terminal.ts:99-119`). Both clients compute `start = offset - data.length`, drop duplicate prefix data (`offset <= this.offset`), and slice partial overlap (`agents/src/ui/terminal/terminal-client.ts:343-355`; `agents-web/src/terminal-client.ts:177-187`). Web reconnection retains the offset, resets `lastSize`, and retries with exponential backoff on close (up to 10s) and on `online` (`agents-web/src/terminal-client.ts:53-56`, `:168-175`, `:189-243`).
5. **Message validation and error paths:** Terminal resizing uses `dimension()` with min bounds and returns explicit 400 errors for invalid dimensions; unknown terminal returns 404 (`terminal.ts:28-33`, `:92-97`); connect errors send an error frame and close 1008 (`index.ts:641-647`); temporary `/ws/terminal/:workspaceId` buffers early input until preferences load and rejects with error on load failure (`index.ts:624-639`); node-pty spawn failures are logged and surfaced (`terminal.ts:64-70`). `closeWorkspace` is called on workspace DELETE (`index.ts:230`) and `terminals.dispose()` on shutdown (`index.ts:736`).
6. **xterm copy/paste primitives and toolbar gating:** Both clients initialize xterm with fit addon, `scrollback: 100000`, `allowTransparency`, theme, resize observer, font loading fit, composition tracking, and a custom key handler for copy; selection state is published to the toolbar and Copy is disabled without a selection; Paste is disabled unless running/connected; Fit is available for an existing terminal (`agents/src/ui/terminal/terminal-client.ts:107-149`, `:180-254`; `agents-web/src/terminal-client.ts:34-57`, `:71-118`; `terminal-page.tsx:580-599`; `Terminal.tsx:202-206`). `xterm.paste()` normalizes newlines and applies bracketed paste (`Clipboard.ts:13-26`, `:43-56`). Web keyboard copy for Cmd+C / Ctrl+Shift+C is handled by the xterm custom key handler; Electron Ctrl+Shift+C is not bound by Theia and reaches xterm's custom handler; macOS Cmd+C works through the copy contribution while the exact terminal textarea is focused.
7. **Unintercepted terminal keys (verified by registration search):** No active global Ark Code/Theia keybinding was found for plain Ctrl+D, Ctrl+L, Tab, or Shift+Tab in terminal focus; `@theia/terminal`'s terminal-scoped Ctrl+A..Z passthrough bindings exist (`terminal-frontend-contribution.js:750-756`) and would handle these correctly in a Theia TerminalWidget, but do not apply to Ark Code panes (finding 1). xterm's `evaluateKeyboardEvent` handles Tab (`HT`) and Shift+Tab (`ESC[Z`), arrows, Enter, Escape, and control-key mappings (`xterm/src/common/input/Keyboard.ts:91-99`, `:38-230`). Note: Monaco editor default keybindings that carry editor-focus `when` clauses were not exhaustively expanded; this statement is based on static registration inspection and runtime context assumptions.
8. **Terminal settings wiring (Electron dialog and Web page):** The desktop dialog loads settings/profiles through `AgentsService.getTerminalSettings()` and saves through `saveTerminalSettings()`, parses JSON argument arrays and KEY=VALUE env lines with duplicate detection and error messages, validates custom executable presence, applies font changes immediately through `onAppearanceChange`, and shows the platform-appropriate copy shortcut from `TERMINAL_COPY_SHORTCUT` (`app/packages/agents/src/ui/terminal/terminal-settings.tsx:36-65`, `:87-145`, `:150-272`; `app/packages/agents/src/ui/keyboard.ts:1-10`; `terminal-page.tsx:259-265`; `agents-service` routes at `index.ts:425-429`). The Web settings component uses the same settings API and auto-saves shell profile changes when there are no pending field edits (`app/packages/agents-web/src/components/TerminalSettings.tsx:35-136`).
9. **Web client protocol behavior vs Electron:** The Web client connects directly to `/ws/terminal/<workspace>/<terminal>` with an offset, handles `ready`/`output`/`exit`/`closed`/`error`, automatically retries on transient error/close, and keeps the socket alive on protocol error messages (`app/packages/agents-web/src/terminal-client.ts:189-243`). Its `canInput()` checks socket `readyState === WebSocket.OPEN` (`:83-85`), and `paste()` rechecks `canInput()` after the async clipboard read (`:107-118`). It has no Theia keybinding interception, so standard terminal control keys reach xterm directly; this is a behavioral difference from the desktop client (findings 1–11).
10. **Workspace/tab synchronization in Web and Electron initial load:** Electron `TerminalPage` loads the current workspace path, reads the last active tab from Theia storage keyed by workspace path, calls `listTerminals`, restores the active tab if present, and auto-creates a terminal only on the first empty load per frontend session (`terminal-page.tsx:314-369`). Web stores the active tab per pathname/workspace in localStorage, syncs tabs on activation/focus/visibility/10s interval, and auto-creates on the first empty load (`Terminal.tsx:52-58`, `:74-98`, `:124-156`).

---

## Summary of highest-priority items

- **Blockers/major:** findings 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 16, 17, 18, 19, 20, 21, 24 — terminal keystroke interception, missing paste routing, native menu role bypass, split clipboard ownership, unbounded PTY buffering/backpressure, lost resize, and Electron tab removal/orphaned PTYs on connection loss.
- **Minor but concrete:** findings 11, 14, 15, 22, 23, 25, 26, 27, 28, 29, 30, 31, 32.
