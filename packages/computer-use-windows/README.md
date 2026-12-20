# @ih-neo/computer-use-windows

**Status: experimental Windows milestone. Strictly read-only by default; guarded system input (self-releasing gestures plus tracked held buttons/keys), guarded UI Automation element actions and guarded `show`/`activate` window lifecycle are opt-in with `allowInput: true`.** This independently packaged Neo native port for `@ih-neo/computer-use` discovers running applications, lists their windows, reads window geometry and UI Automation trees, captures PNG screenshots of an explicitly selected window, probes the desktop lock state, and exposes a read-only `getInputActivity()` sampler for host quiet gates. With explicit opt-in it also exposes a deliberately narrow system-input surface, bounded UIA pattern actions on retained latest-snapshot elements, and background `show` / foreground `activate` lifecycle methods. It is **not wired into production host flows yet**, has no REPL/tool/UI, has no application launch, clipboard/paste, background message input or arbitrary UIA pattern surface, and is not a complete desktop-control provider.

The worker is Neo-owned PowerShell 5.1 + inline C# compiled with `Add-Type`. Its safety shape (bounded framing, serialized work, worker replacement and capability gating) and DSH's Windows system-input semantics (explicit system routes plus always-system `typeText`/`scroll`) were informed by the DSH `cua-windows` reference wrapper (`v0.3.0-rc.2` and the installed rc.3 concept). This package does not port or copy DSH binaries, the native helper, REPL, tools or UI.

## Requirements

- **Windows only**, interactive desktop session. Non-elevated is sufficient for same-integrity apps. On any other platform every operation rejects with `WINDOWS_ONLY` and no worker is spawned.
- **Windows PowerShell 5.1 x64** (`powershell.exe`), `.NET Framework 4.8`, and the `UIAutomationClient`, `UIAutomationTypes` and `System.Drawing` assemblies. The worker compiles its inline C# in memory via `Add-Type`; no prebuilt binary is shipped and no script is written to disk by the provider.
- Node.js 24 or newer. The runtime dependency is only `@ih-neo/computer-use` (public contracts and `NativeError`).

## Usage

```ts
import { createWindowsNativeCuaPort } from '@ih-neo/computer-use-windows'

const port = createWindowsNativeCuaPort({
  // allowInput is omitted/false: strict read-only capabilities and dispatch refusal.
  requestTimeoutMs: 8000,      // handshake, lock probe, discovery, bounds and accessibility
  screenshotTimeoutMs: 15000,  // capture only
  // Host-owned sink. This package never writes screenshots to disk itself.
  saveAttachment: async ({ png, width, height }) => storeAttachment(png, width, height),
})

const caps = await port.getCapabilities()
const apps = await port.listApps()             // running visible applications
const selector = await port.resolveApp(apps[0].id)
const handle = await port.selectApp(selector.id) // in production this follows core consent
const windows = await port.listWindows(handle)
const size = await port.windowSize(handle, windows[0].windowId)
const tree = await port.readAccessibility(handle, windows[0].windowId, { maxElements: 250, maxDepth: 8 })
const shot = await port.screenshot(handle, windows[0].windowId) // requires saveAttachment
const activity = await port.getInputActivity() // read-only: { keyboardAt?, pointerAt? } in this process's clock

await port.dispose() // idempotent; ends/kills the worker and waits for exit
```

### Opt-in input

```ts
const inputPort = createWindowsNativeCuaPort({
  allowInput: true,            // explicit opt-in; launches the worker with -Mode input (input + UIA actions + lifecycle)
  inputTimeoutMs: 30000,       // bounded input dispatch deadline; expiry kills the worker
})

// SendInput methods still require the target window to be in the foreground. systemInput
// methods never activate it; use the separate guarded activate()/show() lifecycle API.
// Input is accepted only when useSystemInput === true; false/omitted rejects INPUT_ROUTE_UNSUPPORTED.
await inputPort.dispatch(handle, windowId, {
  method: 'click',
  target: { x: 120, y: 80 },   // window-local pixels already resolved by the core facade
  button: 'left',
  count: 1,
  modifiers: [],
  holdMs: 0,
  useSystemInput: true,
})
// typeText and scroll are always system input on Windows; they have no background route.
await inputPort.dispatch(handle, windowId, { method: 'typeText', text: 'Hello \u{1F600}' })
await inputPort.dispatch(handle, windowId, { method: 'scroll', target: { x: 120, y: 80 }, delta: { x: 0, y: 120 } })

// Held input is system-only as well. toggleMouse down needs useSystemInput: true; its matching up has no flag.
await inputPort.dispatch(handle, windowId, { method: 'toggleMouse', button: 'left', direction: 'down', useSystemInput: true })
await inputPort.dispatch(handle, windowId, { method: 'toggleMouse', button: 'left', direction: 'up' })
// sendKeyEvent needs useSystemInput: true on both down and up; keys use the same mapped key names
// as pressKey, including shift/ctrl/control/alt/win as the key itself.
await inputPort.dispatch(handle, windowId, { method: 'sendKeyEvent', key: 'ctrl', direction: 'down', useSystemInput: true })
await inputPort.dispatch(handle, windowId, { method: 'sendKeyEvent', key: 'ctrl', direction: 'up', useSystemInput: true })
// dispose attempts to release every still-held button/key before closing; INPUT_RELEASE_FAILED means residual/unknown.

// Guarded UIA element actions use opaque IDs from the latest readAccessibility snapshot.
const tree = await inputPort.readAccessibility(handle, windowId, {})
// Example IDs: ax.<session>.<snapshot-serial>.<node-index>; never raw worker tokens.
const elementId = tree.nodes[0].children[0].children[0].id
await inputPort.dispatch(handle, windowId, { method: 'invoke', elementId })
await inputPort.dispatch(handle, windowId, { method: 'setValue', elementId, value: 'new value' })
await inputPort.dispatch(handle, windowId, { method: 'selectText', elementId, text: 'value', mode: 'select' })
await inputPort.dispatch(handle, windowId, { method: 'performAction', elementId, action: 'toggle' })

// Guarded window lifecycle: show restores in the background (SW_SHOWNOACTIVATE);
// activate explicitly requests foreground. Both never use SendInput.
await inputPort.show(handle, windowId)
await inputPort.activate(handle) // first visible non-minimized window of the app
```

`createWindowsNativeCuaPort(options?)` is synchronous and spawns nothing until the first operation. It returns a `WindowsNativeCuaPort`: every `NativeCuaPort` method from the core plus `getInputActivity(): Promise<WindowsInputActivity>` and `dispose(): Promise<void>`. It can be passed directly as `createCua({ native: port, ... })`. `allowInput: true` claims `invoke`, `performAction`, `setValue`, `selectText`, `activate` and `show` in addition to the eight system-input methods (`mouseMove`, `click`, `toggleMouse`, `drag`, `scroll`, `typeText`, `pressKey`, `sendKeyEvent`) — **20 methods** total. It does **not** claim `launchApp`, `paste` or any background-input route. `getInputActivity()` is available in both read-only and input modes and is not listed in `capabilities.methods`.

### Options

| Option | Default | Meaning |
|---|---|---|
| `allowInput` | `false` | Must be a boolean if present. `true` opts in to the guarded system-input surface, guarded UI Automation element actions and guarded `show`/`activate` lifecycle. Any other value throws `TypeError` synchronously. The worker is launched with `-Mode input` only for `true`. |
| `requestTimeoutMs` | `8000` | Handshake, lock-state probe and metadata/accessibility request deadline. Positive integer up to `600000`. On expiry the worker is killed. |
| `screenshotTimeoutMs` | `15000` | Deadline for a capture request. Same bounds. |
| `inputTimeoutMs` | `30000` | Deadline for one guarded request when `allowInput: true`: system input, UIA element action, `show` or `activate`. Same bounds. Validated even when input is disabled. On expiry the worker is hard-killed. |
| `saveAttachment` | none | `(input: { png: Uint8Array; width: number; height: number }) => string \| Promise<string>`. Receives validated PNG bytes and returns a non-empty durable attachment ID. Without it, `screenshot()` rejects `SCREENSHOT_SINK_UNAVAILABLE` before contacting the worker. |
| `workerScript` | bundled `worker.ps1` next to the module | Worker entry point override. A `.ps1` file is launched through PowerShell with `-Mode read-only` or `-Mode input`; any other file is launched as `powershellPath ?? process.execPath` followed by `[script, "--mode", mode]`. The latter is the test seam for Node fake workers. |
| `powershellPath` | `powershell.exe` (or `process.execPath` for a non-`.ps1` worker) | PowerShell/launcher executable override. |

Invalid options throw `TypeError` synchronously. Handlers are sanitized `NativeError`s from `@ih-neo/computer-use`.

## Capabilities and supported operations

Default (`allowInput` omitted or `false`):

```ts
{
  platform: 'windows',
  methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
  appLevelAccessibility: false,
  systemInput: false,
  keyboard: [],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
  sessionLocked: false, // or true / null: dynamic tri-state from the worker's desktop probe
}
```

With `allowInput: true`:

```ts
{
  platform: 'windows',
  methods: [
    'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
    'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
    'invoke', 'performAction', 'setValue', 'selectText',
    'activate', 'show',
  ],
  appLevelAccessibility: false,
  systemInput: true,
  keyboard: ['window'],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
  sessionLocked: false, // or true / null
}
```

`getCapabilities()` starts the worker if needed, completes the mode-checked handshake, then sends a `lockState` request. A missing/broken PowerShell environment or a worker error fails the capability query instead of advertising methods that cannot run. Returned objects are frozen (including `methods` and `keyboard`); repeated calls with the same mode and observed lock state return the same frozen object, but **every call re-probes the lock state** so a host can recheck before each operation. `getApp` and `getState` are facade-level names; the native port implements them through `resolveApp`/`selectApp` and `listApps`.

### Lock-state probe

The worker's `lockState` operation first checks that its window station is interactive/visible (`GetProcessWindowStation` + `GetUserObjectInformationW(UOI_FLAGS)`), then uses `OpenInputDesktop(0, false, DESKTOP_READOBJECTS)`, `GetThreadDesktop(GetCurrentThreadId())` and `GetUserObjectInformationW(UOI_NAME)` to compare the active input desktop with the worker's own thread desktop. Only a tri-state leaves the worker: desktop names and Win32 error text are never returned, logged or copied into errors.

| `sessionLocked` | Meaning |
|---|---|
| `false` | **Only when confirmed unlocked:** the window station is visible, the input desktop handle opened, both desktop names were read, and the active input desktop is the same desktop as the worker's thread desktop. |
| `true` | **Only when positively on a lock/logon secure desktop:** the active input desktop differs from the worker desktop and is a well-known Windows secure lock/logon desktop object. |
| `null` | Any uncertainty or failure: `OpenInputDesktop` or a name lookup failed (including access denied), names differ for any other reason, the worker reported an unknown/malformed payload, or the probe threw. |

The probe is point-in-time and conservative; it does not claim to eliminate lock races. Core currently fails closed unless `sessionLocked === false` (unknown `null` and locked `true` are both refused). The host should recheck `getCapabilities()` before operations as appropriate.

### System input activity sampler (`getInputActivity`)

`getInputActivity()` is a read-only extension on `WindowsNativeCuaPort` (not a `NativeCuaPort` method and not a capability-list entry). It works in both default read-only and `allowInput: true` input modes, lazily starts the worker if needed, sends no input, and returns `WindowsInputActivity` (`{ keyboardAt?: number; pointerAt?: number }`, exported from the package entry).

- The worker's `activity` operation calls `user32.GetLastInputInfo` (after setting `LASTINPUTINFO.cbSize`) to read the system-wide tick of the last mouse/keyboard input, and `kernel32.GetTickCount64` for the current tick. It computes `age = (uint)nowLow32 - info.dwTime` with unchecked unsigned 32-bit subtraction, which is wrap-safe across the ~49.7-day tick-count rollover for any age below `2^32` ms. `info.dwTime == 0` is treated as "no input activity has been measured yet" and returns `{ ageMs: null }`; a failed `GetLastInputInfo` reports `INPUT_ACTIVITY_UNAVAILABLE`. Only the age leaves the worker — no raw tick, desktop name, window text, path or Win32 diagnostic is returned.
- Node validates `ageMs`: `null` returns `{}` with both fields omitted; a safe integer in `0..4294967295` returns `{ keyboardAt: now - ageMs, pointerAt: now - ageMs }`, where `now = Date.now()` is sampled after the worker reply. Missing, negative, fractional, oversized, non-number or non-object payloads reject `INPUT_ACTIVITY_UNAVAILABLE`; allowlisted worker errors keep that code, unknown worker codes collapse to `NATIVE_OPERATION`, and timeouts/crashes/disposal use the normal sanitized `WORKER_TIMEOUT`/`WORKER_EXITED`/`DISPOSED` paths. No raw worker text reaches an error.
- `GetLastInputInfo` reports **one combined last-input tick**, not separate keyboard and pointer timestamps. When measured, both fields intentionally carry the same conservative timestamp, so a host gate with `events: 'keyboard'` or `events: 'all'` waits for any system input. `GetLastInputInfo` includes synthetic input, **including this provider's own `SendInput` output and other injected input**: after one of this provider's own actions the desktop can look active and a host quiet gate may need a fresh quiet interval again. Errors, unknown/malformed samples, timeouts and lock/inaccessible-session failures must make the host gate fail closed.
- This sampler enables the host's injected gate, e.g. `createComputerUseInputGate({ sample: () => native.getInputActivity() })`. It does not run a gate itself, does not sleep, and does not queue or retry. See Honest limitations for the 32-bit rollover/idle ambiguity and the inability to separate keyboard from pointer input.

### Application discovery and selection

- `listApps()` aggregates **visible top-level windows with a non-empty title in the current session** by full executable path (case-insensitive Windows path grouping). Inaccessible, other-session, untitled and system-odd windows or processes are skipped. The display name is the executable's `FileDescription`, falling back to the executable base name. There is no Start menu catalog in this milestone.
- Each entry has `id` = `winapp.<worker-session>.<hash>`, `name`, `identity: null`, `isRunning: true`, and `pid`. The ID is opaque and stable for the same executable path within one worker session; it is not a secret or an authenticated publisher identity.
- `findApps(query)` returns the same running applications. `null` or `""` returns all discovered apps. Any other string is a case-insensitive literal substring match against the display name or full executable path. It does not list stopped or unobserved installed applications.
- `resolveApp(selector)` refreshes discovery and accepts only:
  1. a current opaque application token;
  2. a Windows absolute executable path (normalized, case-insensitive), or
  3. an exact case-insensitive display name, executable base name, or base name without `.exe`.

  Ambiguous names fail with `AMBIGUOUS_APP`; no match fails with `APP_NOT_FOUND`; an old/unknown `winapp.` token fails with `STALE_APP`. Substring guessing and filesystem probing are not performed. Success returns `{ id, name, attributes: { executable: [fullPath] } }` so core consent can match executable paths (paths are permission attributes, not publisher signatures).
- `selectApp(appId)` runs only after core consent and accepts an application token from the current discovery. It returns an opaque per-session handle `winhandle.<session>.<serial>.<nonce>` bound to the executable path and display name. It does not launch, activate or focus anything.

### Windows, geometry and accessibility

- `listWindows(appHandle)` returns visible top-level windows whose owning process executable path still matches the selected application. `windowId` is an opaque per-handle token (`winwindow.<session>.<serial>.<nonce>`); repeated calls reuse the token for the same HWND. `title` is omitted when empty and is bounded to 512 characters. A window token is valid only with the handle (and app) it was issued for; other handles get `STALE_WINDOW`. Internally the worker also reports `minimized` (`IsIconic`) and Node keeps it for deterministic default `show`/`activate` selection; it is not added to `CuaWindowInfo`.
- `windowSize(appHandle, windowId)` checks the token owner, then asks the worker for the HWND's physical outer bounds via `GetWindowRect`. The worker rechecks that the HWND still belongs to the selected executable path and requests per-monitor-v2 DPI awareness at startup (falling back to `SetProcessDPIAware`) before any drawing or UI Automation call. Only positive widths/heights are returned.
- `readAccessibility(appHandle, windowId, options)` is **window-scoped**. Calling it with `windowId === undefined` (app-level accessibility) rejects `UNSUPPORTED_METHOD`; the facade also refuses it because `appLevelAccessibility` is `false`.
  - The worker reads the Windows UI Automation control-view tree from `AutomationElement.FromHandle`, root at depth 0. Defaults: `maxElements: 250` (capped at `1000`), `maxDepth: 8` (capped at `32`). The Node wrapper enforces the same bounds again on the worker payload.
  - `truncated: true` means a traversal limit was hit or worker/Node text bounds trimmed content. `hasUnreadableElements: true` means a child property read or sibling enumeration failed after the root was readable; readable parts remain in the tree. An unreadable root or invalid/unreadable window gives `ACCESSIBILITY_UNAVAILABLE` or `WINDOW_NOT_FOUND`.
  - A node can report `states` for explicit checkbox, selection and expansion values. A mixed checkbox and a partially expanded branch stay distinct. Missing states are unknown. The walker fetches the name, role and supported state properties together for each child. These flags do not confer permission to act on the element.
  - Node IDs are opaque pre-order IDs `ax.<session>.<snapshot-serial>.<index>`. Every read gets a new serial, even for the same window, so IDs from an earlier snapshot do not belong to the latest one. The worker also emits an opaque `snapshotId` and per-node provider `index`; Node validates and strips them, keeping the provider mapping privately as described below. `showDiff` is accepted for contract compatibility but ignored; there is no diff mode.
- Accessibility read calls have no internal per-call deadline; they are bounded by the Node request timeout, which stops the worker process. Guarded element actions use `inputTimeoutMs` and are bounded the same way. A hung provider therefore loses the worker and all its tokens.

### Screenshots

- `screenshot(appHandle, windowId)` requires `saveAttachment`; it captures only the validated target window. The worker uses `PrintWindow` with `PW_RENDERFULLCONTENT`, retrying once with flag `0` if that fails. It never uses `CopyFromScreen`, so it does not intentionally capture the occluding desktop.
- The worker rejects minimized windows (`IsIconic`), zero/degenerate sizes, sizes beyond 16384 per side or 67,108,864 pixels, oversized PNGs, and failed `PrintWindow` calls with `SCREENSHOT_UNAVAILABLE`. If the window rectangle changes during capture, it returns `WINDOW_CHANGED`. The capture bitmap is sized from the outer window rectangle, so a successful screenshot's `width`/`height` match `windowSize()` when geometry is unchanged.
- The worker encodes PNG in memory; Node validates base64, PNG signature, IHDR dimensions, dimension bounds and agreement between the reported and encoded size. Invalid output becomes `SCREENSHOT_INVALID`; the sink is not called. The sink receives a fresh `Uint8Array` plus dimensions. A thrown sink error, empty return or non-string return becomes `SAVE_ATTACHMENT_FAILED` without exposing the sink's error text. The package itself performs no file or attachment writes.

## Guarded UI Automation element actions and window lifecycle (`allowInput: true`)

These methods are mutations (like `click`) but use Windows UI Automation patterns or Win32 window calls, not `SendInput`. They are advertised and accepted only when `allowInput: true`. With `allowInput` omitted or `false`, `dispatch` rejects element actions and `activate`/`show` reject with `UNSUPPORTED_METHOD` without contacting the worker. Every new guarded element/lifecycle request rechecks `Native.LockState() == 0` inside the worker immediately before calling UIA/`ShowWindowAsync`/`SetForegroundWindow`; locked or unconfirmed-unlocked sessions reject `SESSION_LOCKED`.

### Element snapshot mapping, retention and invalidation

- Only the `-Mode input` worker retains UIA references. `readAccessibility` generates a random worker-local `snapshotId` and assigns each visited node its provider pre-order `index`. In input mode the worker retains the `AutomationElement` list for the **one latest snapshot**, bound to that snapshot ID, raw HWND and selected executable path. In read-only mode it emits the ID/index metadata for protocol consistency but stores no automation references, and the element-action C# is not compiled at all.
- Node validates `snapshotId` (`[A-Za-z0-9._-]{1,128}`) and each provider `index` (non-negative safe integer below 1000, unique), strips both from the returned `AxSnapshot`, and privately maps each opaque Node ID `ax.<session>.<serial>.<index>` to `{ worker snapshotId, provider index }`. The provider index is used verbatim; it can differ from Node's visible pre-order position when Node's depth truncation skips provider subtrees.
- Every new `readAccessibility` attempt clears Node's active snapshot before the worker request and the worker clears its store at the start of its read, so a failed read also invalidates the previous observation, matching the core facade. A successful new read replaces the old snapshot. A `listWindows` refresh that removes the snapshot's window clears it too. Every worker spawn increments the session and clears Node's snapshot mapping; old app/window/element tokens fail `STALE_APP`/`STALE_WINDOW`/`STALE_SNAPSHOT`. The worker's retained references die with it.
- Element actions validate the app handle and window token first, then require that the element ID belongs to the currently active snapshot of that exact `appHandle` + `windowId` in the current worker session. Missing, old, cross-window or cross-handle IDs reject `STALE_SNAPSHOT` locally before any worker request. The worker independently checks its retained snapshot ID, HWND/path scope, provider index, window ownership and lock state. Node sends only raw `hwnd`, selected executable path, worker `snapshotId`, provider `index` and action arguments; opaque app/window/element tokens never reach the worker.
- A successful action does not itself invalidate the snapshot. Observe/read again before relying on changed UI state. All element actions are synchronous UIA calls with no mid-call cancellation; `inputTimeoutMs` expiry kills the worker (outcome unknown, tokens invalid, no retry).

### Supported element actions

All element actions take an opaque snapshot-scoped `elementId`. Node validates argument shapes/bounds before worker contact; the worker validates again and resolves the required pattern **before** calling any mutating UIA method. Missing patterns reject `UNSUPPORTED_PATTERN`; UIA/COM exceptions map to sanitized `ACTION_FAILED`. `dispatched: true` is returned only after the UIA call returns successfully.

| Method | Accepted arguments | Worker behavior |
|---|---|---|
| `invoke` | `elementId`. No other arguments. | Primary action, DSH-style precedence: `InvokePattern.Invoke`; else `SelectionItemPattern.Select`; else `TogglePattern.Toggle`. If none is available rejects `UNSUPPORTED_PATTERN` before acting. Only the first available pattern is called; an exception from it rejects `ACTION_FAILED` without fallback. |
| `performAction` | `elementId`, case-sensitive `action` string, optional `actionArguments` object. | The bounded parameter-free allowlist below. Unknown action strings reject `UNSUPPORTED_ACTION` before worker contact; a non-empty `actionArguments` object also rejects `UNSUPPORTED_ACTION`; an empty `{}` is accepted as no arguments; other `actionArguments` shapes reject `INVALID_ARGUMENT`. |
| `setValue` | `elementId`, `value` string of 0 to 4096 UTF-16 code units (empty allowed). | Requires `ValuePattern`; otherwise `UNSUPPORTED_PATTERN`. If `Current.IsReadOnly` is true rejects `READ_ONLY` before setting. Otherwise `ValuePattern.SetValue(value)`. No `RangeValuePattern` or numeric coercion. |
| `selectText` | `elementId`, non-empty `text` up to 4096 UTF-16 code units, `mode: 'select' \| 'before' \| 'after'` required. | Requires `TextPattern` and `SupportedTextSelection != None`; otherwise `UNSUPPORTED_PATTERN`. Reads the document text with bounded `GetText(65537)`; more than 65536 UTF-16 units rejects `TEXT_TOO_LONG` without changing selection. Finds the first case-sensitive ordinal literal occurrence using bounded `FindText` plus prefix verification; absent text rejects `TEXT_NOT_FOUND`. `select` selects the matched range; `before` collapses the range's end to its start; `after` collapses its start to its end (`MoveEndpointByRange`); then calls `Select()`. Selection happens only in that final call. No prefix/suffix disambiguation, occurrence index or selection verification. |

`performAction` action allowlist (all parameter-free; both short names and DSH `Pattern.Action` aliases are accepted):

| Action string(s) | UIA pattern operation |
|---|---|
| `invoke`, `Invoke.Invoke` | `InvokePattern.Invoke` |
| `toggle`, `Toggle.Toggle` | `TogglePattern.Toggle` |
| `expand`, `ExpandCollapse.Expand` | `ExpandCollapsePattern.Expand` |
| `collapse`, `ExpandCollapse.Collapse` | `ExpandCollapsePattern.Collapse` |
| `select`, `SelectionItem.Select` | `SelectionItemPattern.Select` |
| `addToSelection`, `SelectionItem.AddToSelection` | `SelectionItemPattern.AddToSelection` |
| `removeFromSelection`, `SelectionItem.RemoveFromSelection` | `SelectionItemPattern.RemoveFromSelection` |
| `scroll`, `scrollIntoView`, `ScrollItem.ScrollIntoView` | `ScrollItemPattern.ScrollIntoView` (brings the element into view; not wheel scrolling) |

No `Value.SetValue`, `RangeValue`, `ScrollPattern`, `Transform`, `Window`, `Text`, `Selection`, `Grid`/`Table`, `Dock`, `VirtualizedItem` or synchronization actions are exposed through `performAction`. `setValue` is the dedicated text-value entry point. Unknown actions, wrong action case, missing/wrongly typed fields, oversized strings and extra action arguments are rejected without worker contact; errors never echo caller strings or worker diagnostics.

### Guarded window lifecycle (`show` / `activate`)

Both methods are advertised only with `allowInput: true`, take `(appHandle, windowId?)`, return `{ dispatched: true, foregroundChanged, windowId }` on success, and never call `SendInput`.

- **Target choice:** an explicit `windowId` must belong to the handle (otherwise `STALE_WINDOW`/`INVALID_ARGUMENT`). Without a `windowId`, Node first refreshes the worker's visible-window list for the app (reusing the normal opaque tokens). `activate` deterministically picks the first visible non-minimized window in that order; `show` picks the first visible window, including a minimized one. No eligible window rejects `WINDOW_NOT_FOUND`. The worker then rechecks current window ownership, interactive unlocked lock state and executable path.
- **`show(appHandle, windowId?)`:** calls `ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE=4)` to restore/show in the background without requesting foreground. If the call reports failure rejects `SHOW_FAILED`. `foregroundChanged` compares `GetForegroundWindow()` before and after (`false` unchanged, `true` changed, `null` if either was null/zero). It does not call `SetForegroundWindow`.
- **`activate(appHandle, windowId?)`:** if minimized, requests restore with `ShowWindowAsync(hwnd, SW_RESTORE=9)`; then requires the foreground to be the target, calling `SetForegroundWindow(hwnd)` when needed. If Windows refuses or the target is still not foreground at the check, rejects `FOREGROUND_DENIED` (the restore request may already have happened). On success reports `foregroundChanged` by comparing before/after, with `null` when either foreground handle was null/zero. This intentionally disrupts the operator's foreground; `dispatched`/`foregroundChanged` are observations at return, not proof the window stays foreground.
- **`launchApp` remains unavailable** in read-only and input modes: the catalog lists only running apps with visible titled windows and the provider has no installed-app/Shell launch surface. It rejects `UNSUPPORTED_METHOD` without worker contact.

## Opt-in guarded system input (`allowInput: true`)

The eight system-input methods are **system-only**. In this section they use only `user32.dll` `SendInput` with absolute mouse/relative wheel or virtual-key/Unicode keyboard packets. There is **no** `PostMessage`/`SendMessage` background-input fallback, no clipboard or paste, no launch and no elevation helper. The separate guarded `activate`/`show` methods above and UIA element actions never use `SendInput`; the `SendInput` methods themselves still never activate or restore a window.

### Route and authorization boundary

- `mouseMove`, `click`, `drag`, `pressKey` and `sendKeyEvent` (both `down` and `up`) accept a `NativeCall` only when `useSystemInput === true`. `toggleMouse` requires `useSystemInput === true` for `direction: 'down'`; its `direction: 'up'` release carries no route flag and must omit `useSystemInput` (any present value rejects `INVALID_ARGUMENT`, matching core's rule that a release follows the route of its press). For the flag-requiring calls, `false` or omitted rejects `INPUT_ROUTE_UNSUPPORTED` before any worker request; a non-boolean value rejects `INVALID_ARGUMENT`. The provider never silently falls back to background input or to system input.
- `typeText` and `scroll` are always system input on DSH Windows. Their `NativeCall` shapes carry no route flag; the provider treats them as system input regardless of any extra field. Core/host input gates must gate them as system input before native dispatch.
- `paste`, `launchApp` and unknown methods reject `UNSUPPORTED_METHOD` before the worker, even with `allowInput: true`. `invoke`, `performAction`, `setValue`, `selectText`, `activate` and `show` are handled by the guarded UIA/lifecycle section above, not by the `SendInput` path. Held buttons/keys are offered only as explicit `toggleMouse`/`sendKeyEvent` transitions with the tracking and best-effort dispose-time release described below; a hard-killed worker still cannot be guaranteed to release them.
- With `allowInput` false or omitted, every `dispatch` call rejects `UNSUPPORTED_METHOD` without evaluating the call or contacting the worker, exactly as in the read-only milestone.
- Opaque app handles and window tokens are validated before any input request. Only the raw HWND and selected executable path are sent to the worker, which rechecks same-session ownership (`IsWindow`, process path match) before input. Wrong handle/window pairs fail `STALE_APP`/`STALE_WINDOW`/`INVALID_ARGUMENT` locally.
- Core consent, system-input approval, policy blocking and input-gap/desktop-queue gates belong to the host/core layer and are outside this standalone provider. Passing a provider handle directly to `port.dispatch` bypasses those facade gates by design of the `NativeCuaPort` contract.

### Target validation, foreground and coordinates

Before **any** `SendInput` for a request, the worker:

1. Parses the HWND, rechecks `IsWindow` and that the current owning process executable path still equals the selected app path (same worker session); otherwise `WINDOW_NOT_FOUND`.
2. Rejects a minimized window (`IsIconic`) with `WINDOW_MINIMIZED`.
3. Reads current outer bounds with the same `GetWindowRect` geometry used by `windowSize` and `PrintWindow` screenshots. Bound targets must be finite window-local pixels inside that outer rectangle: Node rejects non-finite/negative values, values above `65535`, `elementId` targets and unresolved `relative` targets with `INVALID_ARGUMENT`; the worker rejects points outside the live rectangle with `INVALID_ARGUMENT` before input.
4. Validates the gesture arguments (button, direction, count, modifiers, hold time, key/VK, wheel steps, text length) again in C#, including held-input state for `toggleMouse`/`sendKeyEvent` and transient collision checks, before any input.
5. Requires `GetForegroundWindow() == target HWND`; otherwise it rejects `TARGET_NOT_FOREGROUND` **without sending input**. The provider never activates or focuses the target. Foreground is checked again before each input step in multi-step sequences. Because `SendInput` is global, a focus change between the check and the system call is an unavoidable TOCTOU risk; foreground can also change mid-sequence. If it does, the worker stops further steps, attempts to release any keys/buttons it pressed, and reports `TARGET_NOT_FOREGROUND`.

On success the mapped physical screen pixel is `rect.Left + round(x)` / `rect.Top + round(y)` (the current outer-window top-left plus the window-local pixel). It is normalized into `0..65535` across the physical virtual desktop (`SM_XVIRTUALSCREEN`, `SM_YVIRTUALSCREEN`, `SM_CXVIRTUALSCREEN`, `SM_CYVIRTUALSCREEN`) and sent with `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`. The read-only worker class and the input worker class both request per-monitor-v2 DPI awareness (`SetProcessDpiAwarenessContext(-4)`, falling back to `SetProcessDPIAware`) in their static constructors before any drawing, UI Automation, bounds or input-coordinate use. There is no `SetThreadDpiAwarenessContext` or per-call re-awareness.

### Supported gestures

| Method | Accepted arguments | Worker behavior |
|---|---|---|
| `mouseMove` | `target: { x, y }`, `useSystemInput: true`. No `button`, `count` or `holdMs`. | Validates/foreground, sends one absolute move. Self-releasing: no held state. |
| `click` | `target: { x, y }`, `button: 'left' \| 'right' \| 'middle'`, `count: 1 \| 2`, `modifiers` (pointer set: `ctrl`/`control`, `alt`, `shift`, `win`, deduplicated), `holdMs` integer `0..5000`, `useSystemInput: true`. | Moves to target, presses deduplicated modifiers down in given order, then for each click count sends button down, optional bounded `holdMs` sleep, button up. Releases remaining modifiers in reverse order in `finally`; a held button is released in `finally`. `count: 2` sends two down/up pairs (Windows decides double-click classification by timing/rectangle). |
| `toggleMouse` | `button: 'left' \| 'right' \| 'middle'`, `direction: 'down'` with `useSystemInput: true`, or `direction: 'up'` with `useSystemInput` omitted. | Down rejects `INVALID_ARGUMENT` if that button is already tracked as held; up rejects `INVALID_ARGUMENT` if it is not tracked. Both validate target ownership/minimization and require target foreground. Down sends one button-down and tracks it; up sends one button-up and removes it only after `SendInput` accepts it. No implicit pointer move or coordinates. |
| `drag` | `from: { x, y }`, `to: { x, y }`, same `button`/`modifiers` set as `click`, `useSystemInput: true`. No hold or duration option. | Moves to `from`, presses modifiers, button down, then 12 linear interpolation steps from `from` to `to` (11 sleeps of 10 ms) with foreground checks and absolute moves, then button up and modifier releases in reverse. Button/modifiers are also released in `finally`. |
| `scroll` | `target: { x, y }`, `delta: { x, y }` with finite numbers. No route option. | Moves to target, then sends wheel notches. Vertical `delta.y` uses `MOUSEEVENTF_WHEEL` (positive = Windows positive wheel delta); horizontal `delta.x` uses `MOUSEEVENTF_HWHEEL` (positive = Windows positive horizontal delta). Each axis maps `sign(delta) * round(abs(delta) / 120)` notches, one notch = `WHEEL_DELTA` 120, maximum 100 notches per axis. Non-finite/non-number deltas, a nonzero delta whose rounded notch count is 0, either axis beyond 100 notches, zero on both axes, or delta magnitude above the limit reject `INVALID_ARGUMENT`. Vertical notches are sent before horizontal; successive notches within an axis are spaced 8 ms. |
| `typeText` | `text` non-empty string of at most 4096 UTF-16 code units. No route option. | For each UTF-16 code unit (including both halves of a surrogate pair) sends a `KEYEVENTF_UNICODE` key-down and key-up with `wScan` set to that code unit and `wVk` zero. No clipboard, no `VkKeyScan`, no layout translation, no implicit Enter/Tab for newlines. Control characters/line breaks may not produce text in a target. No keys are held; a foreground loss between units stops further typing and reports `TARGET_NOT_FOREGROUND` (already-typed prefix remains). |
| `pressKey` | `key` string (common DSH key name, case-insensitive), `modifiers` (keyboard set: `ctrl`/`control`, `alt`, `shift`; `win` is rejected for keyboard modifiers), `useSystemInput: true`. | Maps the key name to a virtual-key code in Node, deduplicates modifiers, then in the worker validates the VK against an independent allowlist. Presses modifiers down in given order, sends key down, key up, then releases remaining modifiers in reverse. Uses `MapVirtualKeyW(VK_TO_VSC)` for the scan code and `KEYEVENTF_EXTENDEDKEY` for extended keys. Cleanup in `finally` releases a held key/modifier. |
| `sendKeyEvent` | `key` mapped by the same Node allowlist as `pressKey` (including `shift`, `ctrl`/`control`, `alt`, `win`/`meta`/`super`/`lwin` when used as the key itself), `direction: 'down' \| 'up'`, `useSystemInput: true` in both directions. | Down rejects `INVALID_ARGUMENT` if that virtual key is already tracked as held; up rejects `INVALID_ARGUMENT` if it is not tracked. Both validate target ownership/minimization and require target foreground. Down sends one VK-down and tracks it (aliases resolving to the same VK share held state); up sends one VK-up and removes it only after `SendInput` accepts it. Uses `MapVirtualKeyW` scan codes and `KEYEVENTF_EXTENDEDKEY` like `pressKey`. |

Unknown buttons/modifiers/keys and disallowed keyboard `win` reject `UNSUPPORTED_INPUT` before any input (Node rejects before the worker request). Wrong types/counts, `holdMs` outside `0..5000`, non-integer/unsafe counts, empty or oversized text, `win`/malformed modifier arrays, `elementId`/relative coordinates and non-finite coordinates reject `INVALID_ARGUMENT`. No caller-supplied string is copied into an error message.

**Supported `pressKey` key names** (case-insensitive; whitespace, `_` and `-` are ignored in multi-character names):

- Letters `a`–`z` / `A`–`Z`, digits `0`–`9`, function keys `F1`–`F24`, `numpad0`–`numpad9`, `numpadmultiply`, `numpadadd`, `numpadseparator`, `numpadsubtract`, `numpaddecimal`, `numpaddivide`.
- `enter`/`return`, `escape`/`esc`, `tab`, `space`/`spacebar`/`' '`, `backspace`/`back`, `delete`/`del`, `insert`/`ins`, `home`, `end`, `pageup`/`pgup`, `pagedown`/`pgdn`, `up`/`arrowup`, `down`/`arrowdown`, `left`/`arrowleft`, `right`/`arrowright`, `capslock`/`caps`, `numlock`, `scrolllock`, `printscreen`/`prtsc`/`prtscreen`, `pause`/`break`, `contextmenu`/`apps`/`menu`.
- `shift`, `ctrl`/`control`, `alt`, `win`/`meta`/`super`/`lwin` when used as the key itself.
- Unshifted US-layout punctuation keys: `-`/`minus`, `=`/`equal`/`equals`, `,`/`comma`, `.`/`period`/`dot`, `/`/`slash`, `` ` ``/`backtick`/`backquote`/`grave`/`tilde`, `[`/`leftbracket`/`bracketleft`, `\`/`backslash`, `]`/`rightbracket`/`bracketright`, `;`/`semicolon`, `'`/`quote`/`apostrophe`.

`pressKey` sends virtual-key transitions using the active keyboard layout; it is not a literal-character API. Shifted symbols such as `+`, `*`, `?`, `:`, `"` and uppercase punctuation are not key names here (`UNSUPPORTED_INPUT`); use `typeText` for literal characters or combine an unshifted key with the `shift` modifier. `win` is intentionally unavailable as a keyboard modifier, matching core policy; pointer gestures accept `win` as listed above. Unknown key names reject before any input.

**Held-state interactions.** While an entry is held, transient `click`, `drag` or `pressKey` that would press or release the same tracked button, modifier or virtual key reject `INVALID_ARGUMENT` before any input, so their self-releasing cleanup cannot corrupt held state. `mouseMove`, `scroll` and `typeText` do not touch the tracked held set and remain usable (for example, moving while a toggled button is down). `toggleMouse down` / `sendKeyEvent down` reject a duplicate tracked button/VK before sending. Unknown buttons/keys still reject `UNSUPPORTED_INPUT` before the worker; invalid directions/shapes reject `INVALID_ARGUMENT`.

### Acknowledgement, serialization and validation

- The Node client serializes every request through one queue; input tasks share that queue with read-only tasks, so only one worker request is in flight at a time. A worker handles requests synchronously in order.
- Every `SendInput` batch checks the returned count equals the exact number of packets submitted. Zero or partial acceptance rejects `INPUT_FAILED`. The real worker returns `{ dispatched: true, events: <positive integer> }` only after all expected batches were accepted by `SendInput`. Node requires `dispatched === true` and, when `events` is present, a positive safe integer; malformed/incomplete success frames reject `NATIVE_OPERATION`. (A minimal `{ dispatched: true }` from a fake worker is accepted as an acknowledgement.) Only then does `dispatch` resolve `{ dispatched: true }`.
- `dispatched: true` is evidence that Windows accepted input packets, **not** proof that the intended application effect happened. Observe the target again before continuing.
- Worker errors are mapped through a fixed allowlist; raw Win32 errors, target text, paths and desktop names never enter an error.

### Held input tracking and dispose-time release

- The worker `SendInput` path keeps an ordered `Held` list of accepted button-down and virtual-key-down events (buttons and VKs share one acquisition order). `toggleMouse down` / `sendKeyEvent down` reject an already-tracked button/VK with `INVALID_ARGUMENT` before sending; `up` requires the tracked entry or rejects `INVALID_ARGUMENT` before sending. Tracking changes only after `SendInput` accepts the packet: a failed down is not tracked; a failed up stays tracked for later cleanup.
- Node keeps a matching ordered mirror of confirmed held transitions (updated only after the action acknowledgement is validated). It is reset only when the worker session really changes.
- On `dispose()`, when the port is input-enabled, the worker is idle/ready/alive and the mirror is non-empty, the client sends one `releaseHeld` request **before** stdin EOF/kill cleanup. Worker `ReleaseHeld` emits one `SendInput` batch of button-up/VK-up packets for all tracked entries in reverse acquisition order, requires the accepted count to equal the tracked count, clears tracking only on success, and replies `{ dispatched: true, released: <count>, remaining: 0 }` (or `released: 0` if a release is requested while nothing is tracked). Node requires `dispatched === true`, `released === expected held count`, and `remaining === 0`; only then clears its mirror and proceeds to close. With an empty mirror no `releaseHeld` request is sent.
- `dispose()` waits for that bounded release (bounded by `inputTimeoutMs`, with the normal EOF → kill → SIGKILL process-exit escalation) and is idempotent. If release is refused (`INPUT_FAILED` or any worker error), times out, the worker exits/crashes, or the acknowledgement is missing/malformed/mismatched, the worker is still closed/killed and `dispose()` rejects with the sanitized `INPUT_RELEASE_FAILED` error; repeated calls return the same rejected promise. A worker that was busy with another request when dispose started is cancelled/killed as before and receives no release request. If the worker was already dead, or was replaced after dying while entries were held, Node never spawns a replacement worker to release them and reports `INPUT_RELEASE_FAILED` on dispose when it knows about the residual. No input or release is retried automatically.
- **Residual risk:** a timeout, exit, crash or hard-kill while input is held can make release impossible. The OS may keep a button or key pressed until physical input or OS recovery; the worker's `finally` blocks only cover in-flight self-releasing gestures, not a killed process. `INPUT_RELEASE_FAILED` on dispose means held input may remain pressed; the host must treat the desktop outcome as unknown, surface it to the operator, observe/recover desktop state, and never blindly replay the input or release sequence. After any own action, `getInputActivity()` also sees that synthetic input, so a host quiet gate may wait a fresh quiet interval.

## Worker lifecycle, protocol and errors

- **Process and mode:** one persistent child at a time, launched lazily with `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File <worker.ps1> -Mode read-only|input` (`windowsHide: true`, no shell, no temp script). The bundled script defaults to `read-only` if invoked manually without `-Mode`; the port always passes the mode explicitly. In `read-only` mode only the read-only inline C# is compiled; `readAccessibility(..., retain=false)` never populates `SnapshotStore`, and no element-action or `Show`/`Activate` C# exists. In `input` mode the guarded system-input inline C# and a separate UI Automation/lifecycle C# source are appended and compiled too. The script is ASCII; non-ASCII text arrives as UTF-16 through JSON.
- **Readiness:** the first frame is `{"event":"ready","protocol":1,"input":false}` in read-only mode or `{"event":"ready","protocol":1,"input":true}` in input mode. Node requires `protocol === 1` and `input === allowInput`; missing/mismatched readiness stops the worker with `WORKER_PROTOCOL`. A failed compile/load exits non-zero before ready (`WORKER_EXITED`/`WORKER_START_FAILED`).
- **Framing:** UTF-8 JSON Lines over stdin/stdout. Requests are `{ id, method, params }`; replies are `{ id, ok: true, result }` or `{ id, ok: false, code }`. Stdout frames are bounded to 16 MiB; an oversized, malformed, unexpected-ID or premature frame stops the worker with `WORKER_PROTOCOL`. Stderr is discarded after bounded stream consumption and is never copied into an error. Error text is fixed per code; worker-supplied error messages are ignored and unknown worker codes collapse to `NATIVE_OPERATION`. Worker payloads are shape-checked before use.
- **Worker methods:** `listApps`, `listWindows`, `windowSize`, `readAccessibility`, `screenshot`, `lockState`, `activity` (in both modes), and only in input mode `mouseMove`, `click`, `toggleMouse`, `drag`, `scroll`, `typeText`, `pressKey`, `sendKeyEvent`, `releaseHeld`, `invoke`, `performAction`, `setValue`, `selectText`, `activate`, `show`. Read-only mode rejects guarded method names as `INVALID_ARGUMENT`; the Node port never sends them in read-only mode.
- **Serialization and timeouts:** one Node task runs at a time; a task starts/handshakes a worker if needed and may exchange one request. Metadata/AX/lock requests use `requestTimeoutMs`, screenshots use `screenshotTimeoutMs`, input/element/lifecycle guarded requests use `inputTimeoutMs`. A timeout calls Node's `child.kill()` on the worker (hard process termination on Windows), rejects the in-flight call with `WORKER_TIMEOUT`, and never retries it. A crash/exit rejects with `WORKER_EXITED`; a spawn failure gives `WORKER_START_FAILED`.
- **Replacement and stale tokens:** each worker spawn increments a session. The next operation after a loss starts a new worker and clears all application tokens, app handles, window tokens, snapshot serials and the active element mapping. Tokens/element IDs from an earlier session then fail `STALE_APP`, `STALE_WINDOW` or `STALE_SNAPSHOT` instead of being replayed against the replacement. Resolving or selecting the old app ID is rejected. A request rejected locally for `STALE_APP`/`STALE_WINDOW`/`STALE_SNAPSHOT` is never mapped to a replacement worker.
- **Disposal:** `dispose()` is idempotent and returns the same cleanup promise. Queued/in-flight calls reject `DISPOSED`; an idle worker is ended through stdin EOF, an active or EOF-ignoring worker is killed; disposal waits for process exit (with a kill escalation). Before closing an idle live input-mode worker that has tracked held buttons/keys, disposal first sends one bounded `releaseHeld` request and validates its count acknowledgement; release failure still closes the worker and rejects with `INPUT_RELEASE_FAILED`. Later calls reject `DISPOSED`.

### Timeout, kill and partial-effect semantics

`SendInput` itself is a synchronous, non-cancellable OS call. The worker does not claim mid-`SendInput` cancellation. `inputTimeoutMs` is enforced by Node killing the worker process; it cannot recall packets already delivered. In particular:

- If the worker is killed between a key/button/modifier down and its matching up, or while `holdMs`/drag/wheel/typing is in progress, the OS input state may retain a pressed key or mouse button. The worker's `finally` cleanup only runs while the worker is alive. A killed worker cannot send releases.
- Explicitly held entries (`toggleMouse down`, `sendKeyEvent down`) survive between requests in the worker's ordered tracking list and are released by `releaseHeld` during a graceful disposal of an idle worker. If the worker times out, crashes, exits, is hard-killed while busy, or was already lost/replaced, that release may be impossible; Node never starts a replacement worker to synthesize ups, never retries the input, and `dispose()` reports `INPUT_RELEASE_FAILED` when residual held state is known. The OS may still consider those buttons/keys pressed until physical input or OS recovery.
- A timeout, `DISPOSED`, `WORKER_EXITED` or connection loss during an input therefore has **unknown outcome**: some or all events may already have been delivered, and cleanup may be incomplete. `WORKER_TIMEOUT` with the current message states the worker was stopped, not that no input occurred. The host must treat these as outcome-unknown (not "not dispatched") and observe/recover the desktop before continuing. No automatic retry is performed by Node.
- `INPUT_FAILED` from a mid-sequence `SendInput` mismatch also has unknown/partial effect; the worker attempts best-effort release of anything it tracked while still alive, but a failing injection path may also fail those releases.
- `TARGET_NOT_FOREGROUND` before the first step means no input packet was sent for that request. If foreground is lost after an earlier step (e.g. after moving/typing a prefix or pressing a modifier), the worker stops and best-effort releases tracked state; the earlier accepted packets remain. Release packets are global OS input and cannot be steered to a chosen window.
- The next deliberate operation after a loss starts a fresh worker with new tokens; that is replacement, not retry.

UIA element actions and lifecycle calls are also synchronous, non-cancellable OS/provider calls. A worker timeout, `DISPOSED`, crash or `ACTION_FAILED` after the call started can mean the mutation or restore request was partially or fully applied and the acknowledgement was lost; the host must treat those as potentially outcome-unknown, observe fresh state and never blindly retry. `UNSUPPORTED_PATTERN`, `READ_ONLY`, `TEXT_NOT_FOUND`, `TEXT_TOO_LONG`, `UNSUPPORTED_ACTION`, `STALE_SNAPSHOT` and `SESSION_LOCKED` are decided before the mutating UIA call/window call for that request and mean that request performed no action (a concurrent UI change is still possible). `FOREGROUND_DENIED` can follow a failed/partial `SW_RESTORE` request already posted by `activate`; `SHOW_FAILED` means the background show call was refused.

| Code | When |
|---|---|
| `WINDOWS_ONLY` | Any operation on a non-Windows platform. No worker is spawned. |
| `UNSUPPORTED_METHOD` | Read-only provider refuses all dispatch and `launchApp`/`activate`/`show`; input-enabled provider refuses non-advertised methods (`paste`, unknown), always refuses `launchApp`, and refuses app-level accessibility. |
| `INVALID_ARGUMENT` | Bad argument shape/value at the port or worker boundary, malformed input/UIA arguments (including empty/oversized element IDs, values or select text, bad select mode, wrong `actionArguments` shape), bad toggle/key-event direction, duplicate held press, release of an unheld button/key, transient gesture collision with held input, out-of-window coordinates, unsupported wheel step magnitude, bad lock/operation payload, etc. |
| `INPUT_ROUTE_UNSUPPORTED` | Node-only rejection: `mouseMove`, `click`, `drag`, `pressKey`, `sendKeyEvent` (down or up) or `toggleMouse down` was requested without `useSystemInput: true`. No worker request, no fallback. |
| `TARGET_NOT_FOREGROUND` | Worker rejection: target HWND is not the strict foreground window (or lost foreground mid-sequence); input was stopped without activating anything. |
| `WINDOW_MINIMIZED` | Worker rejection: target window is minimized; no input was sent. |
| `INPUT_FAILED` | `SendInput` accepted fewer packets than expected, or virtual-desktop normalization was unavailable. Outcome may be partial/unknown. |
| `INPUT_ACTIVITY_UNAVAILABLE` | Read-only: `GetLastInputInfo` failed/returned false or the worker's `activity` payload was missing/malformed/out of range (`ageMs` must be `null` or a safe integer `0..4294967295`). No input was sent; the worker stays alive. |
| `INPUT_RELEASE_FAILED` | Node-only dispose outcome: held input release was refused, timed out, the worker exited/crashed during release, its count acknowledgement was missing/malformed/mismatched, or residual held input is known after worker loss/busy disposal. The worker has already been closed/killed; keys or buttons may still be pressed; outcome unknown; never retried automatically. |
| `UNSUPPORTED_INPUT` | Unsupported key name/VK, button, modifier, or gesture combination, rejected before input. |
| `APP_NOT_FOUND` / `AMBIGUOUS_APP` / `STALE_APP` | Application resolution/selection result, including old-session app tokens or handles. |
| `STALE_WINDOW` / `WINDOW_NOT_FOUND` / `WINDOW_CHANGED` | Window token not valid for this handle/session, window/owner gone, or geometry changed during capture. |
| `ACCESSIBILITY_UNAVAILABLE` | The window root tree could not be read. Partial child failures use snapshot flags instead. |
| `STALE_SNAPSHOT` | Element ID is absent from the active snapshot, belongs to an older/failed/different-window/different-handle/earlier-session snapshot, or the worker's retained snapshot ID/scope/index no longer matches. |
| `UNSUPPORTED_PATTERN` | Required UIA pattern is unavailable, the element has no supported primary action for `invoke`, or `TextPattern` selection is unsupported; rejected before the mutating UIA call. |
| `UNSUPPORTED_ACTION` | Unknown/wrong-case `performAction` action, non-empty `actionArguments`, or a worker-side unsupported action token; rejected before worker or action. |
| `READ_ONLY` / `TEXT_NOT_FOUND` / `TEXT_TOO_LONG` | `setValue` target is read-only; `selectText` literal was not found; element text exceeded the 65536 UTF-16-unit scan bound. No selection/value mutation was attempted. |
| `ACTION_FAILED` | A UIA pattern query/call threw or could not complete. If thrown after entering a mutating call, outcome may be partial/unknown. |
| `FOREGROUND_DENIED` / `SHOW_FAILED` | `activate` could not establish target foreground (restore may already have been requested); `show` background restore call was refused. |
| `SESSION_LOCKED` | Worker-side lock recheck is not confirmed unlocked (`Native.LockState() != 0`) for a guarded UIA element action or `show`/`activate`; no action was taken. |
| `SCREENSHOT_UNAVAILABLE` / `SCREENSHOT_INVALID` / `SCREENSHOT_SINK_UNAVAILABLE` / `SAVE_ATTACHMENT_FAILED` | Capture failed or rejected, payload failed validation, no sink configured, or sink failed/returned no attachment ID. |
| `WORKER_TIMEOUT` / `WORKER_EXITED` / `WORKER_START_FAILED` / `WORKER_PROTOCOL` / `WORKER_CLEANUP` | Worker lifecycle failures. During input/UIA/lifecycle calls, timeout/exit/cleanup failures mean outcome unknown. |
| `NATIVE_OPERATION` | Worker reported an unknown/error code or malformed payload not covered above. |
| `DISPOSED` | Port was disposed. During input/UIA/lifecycle calls, outcome unknown. |

`windowsError(code, message?)` in `worker-client.ts` exposes the provider-owned codes and fixed messages; the worker's reportable allowlist is a strict subset (no `INPUT_ROUTE_UNSUPPORTED`; unknown worker codes collapse to `NATIVE_OPERATION`).

## Honest limitations and risks

1. **Not wired into production.** This package is standalone; host consent, tool surface, persistence, attachment storage, authorization UI, input-gap/desktop-queue gates and outcome-unknown policy are outside it. No claim is made that a host enables or exposes it. Core currently fails closed unless the lock probe reports `sessionLocked === false`.
2. **Identity is executable path, not publisher authentication.** A file at the same path, renamed copies, shims or another process under the same path are not cryptographically distinguished. Windows ACLs/session boundaries decide what the worker can see; protected or elevated apps are simply skipped or unavailable. This is not a security boundary against a malicious local process.
3. **System input is intrusive and foreground-strict.** `SendInput` injects into the foreground desktop, not a target-specific message queue. Foreground must strictly be the target HWND at every check; the `SendInput` methods themselves never activate or restore windows. A focus change between check and injection, desktop lock, secure desktop/UAC, screensaver, another desktop or a hung target can cause loss/redirection of events. `TARGET_NOT_FOREGROUND` is defensive; it cannot eliminate the OS-level race. The separate opt-in `activate` method can request foreground explicitly; using it before system input is a host/model choice with its own disruption.
4. **UIPI / integrity levels block input.** A non-elevated or lower-integrity worker cannot inject into a higher-integrity/elevated foreground window; Windows may reject or partially drop packets. The provider does not elevate and maps failed/partial acceptance to `INPUT_FAILED`, but a blocked target may also show misleading acknowledgement limits. Raw-input-only games and some protected surfaces may ignore `SendInput` even when accepted. There is no guarantee any application processes the event.
5. **Foreground/gate timing, held input and partial effects.** `holdMs` is limited to `5000` ms; drag is a fixed 12-step/10 ms interpolation with no caller duration; wheel is at most 100 notches per axis and horizontal wheel support depends on the target application handling `WM_MOUSEHWHEEL`. A timeout hard-kills the worker and may leave held input or deliver only a prefix. Held `toggleMouse`/`sendKeyEvent` state is process-local to the worker that pressed it: graceful disposal of an idle live worker attempts one reverse-order `releaseHeld` batch, but a busy, dead, crashed, hard-killed or replaced worker cannot release; `INPUT_RELEASE_FAILED` reports known residual and the OS may keep keys/buttons pressed until physical/OS recovery. Host must treat killed/timed-out/disposed/errored/lost-worker held input as partial or outcome-unknown, surface it to the operator and never blindly retry input or release. There is no mid-call cancellation or rollback, and held input is not released automatically on worker EOF.
6. **DPI/multi-monitor mapping is Win32 and awareness-dependent.** Physical pixels rely on Windows honoring per-monitor-v2 awareness; mixed-DPI, per-app compatibility overrides or unusual virtual-desktop layouts can produce different bounds or rounding. Absolute coordinates use the virtual desktop metrics captured at send time; window movement/resizing between facade resolution and dispatch is not locked. A window that moved without resizing is mapped using current bounds; a resized window may place old local coordinates differently. Coordinates outside the live outer rectangle reject before input.
7. **Keyboard is virtual-key/layout based, text is UTF-16-unit based.** `pressKey` supports only the documented key names and active layout; shifted symbols, dead keys, IME composition, AltGr and arbitrary Unicode key names are not synthesized. `typeText` sends one Unicode packet pair per UTF-16 code unit including surrogate halves; some targets/UIs may not assemble supplementary characters, line breaks or control characters, and there is no clipboard workaround. Text is not a key command; use `pressKey` for Enter/Tab/accelerators.
8. **Screenshot fidelity is PrintWindow-dependent.** GPU-accelerated, DirectComposition, protected/DRM, layered or some UWP/packaged windows may render blank/black, partial, or refuse capture; minimized windows are rejected. Only target-window content is requested, never desktop compositing. There is no cursor capture, animation, OCR or pixel normalization. The 16 MiB frame / 11 MiB PNG caps reject very large captures.
9. **Accessibility is Windows UI Automation control-view only.** The tree may be sparse, lazy, slow, or unavailable for custom-drawn apps, and control names/roles are provider-defined. Only limits and partial-read flags are reported; no diff mode, listActions/getActionSchema, app-level tree or cross-window snapshot is implemented. Large names are truncated and flagged. Guarded element actions cover only the documented bounded patterns; `invoke` tries Invoke then SelectionItem.Select then Toggle only. `performAction` is parameter-free and does not cover Value/Range/Scroll/Transform/Window patterns. Pattern availability and semantics vary by provider/app; a provider may expose a pattern and still fail or ignore the call. `selectText` selects the first literal occurrence only, scans at most 65536 UTF-16 units, and does not verify the selection after `Select()`; custom/normalized text providers may differ. UIA calls can block or prompt; the worker timeout kills the worker but cannot cancel the in-flight call or roll back changes. Elevated/protected apps may reject patterns (mapped to `ACTION_FAILED`).
10. **Discovery is visible windows only in this desktop session.** Apps without a titled visible top-level window, background services and other desktops/sessions are absent. There is no installed-app catalog, launch target, icon, AUMID or publisher lookup.
11. **Lock state is a point-in-time desktop-name comparison, not a security oracle.** Only `false` confirms the active input desktop is the worker's own desktop. `true` is limited to positively named secure lock/logon desktops; access-denied/name-lookup failures or other desktop differences are reported `null` (unknown), never guessed. Races with locking/unlocking, secure prompts, disconnected sessions and non-interactive window stations remain; core must keep failing closed on `true`/`null`.
12. **Worker is a separate process, not a sandbox.** The read-only worker runs target UI Automation/capture in its own process to contain hangs; the opt-in input worker can synthesize system input, retain the latest snapshot's automation references, invoke bounded UIA patterns and request window show/foreground changes. `Add-Type` and `.NET` startup are outside this package's control. The protocol bounds frames/memory growth and kills offending workers, but a compromised local environment is out of scope. In read-only mode the input/action C# is not compiled and no automation references are retained, but the script file itself contains the guarded source strings.
13. **Sensitive content.** Application names, executable paths, window titles, accessibility names and screenshots are returned to the caller/model through the core facade. Desktop names from the lock probe are never returned. Consent, redaction and any model guidance are host responsibilities.
14. **Real `SendInput` delivery was live-verified only against the package's own temporary fixture; third-party applications remain unverified.** Fake-worker tests cover routing, mapping, held-state tracking/release, rejection, validation, timeouts, disposal and sanitization; the real PowerShell worker compiled/handshook in both modes, the real read-only smoke passed (including a real `getInputActivity()` sample reported only as an age), and the own-fixture real UIA element smoke passed against the 20-method input worker. The optional own-fixture `IH_CUA_WINDOWS_INPUT_SMOKE=1` test (including `toggleMouse`/`sendKeyEvent` and a post-input activity age) was explicitly opted in and passed against the package's own temporary fixture on an attended unlocked desktop; see the input-smoke evidence below. It briefly took foreground only for that uniquely named fixture. No third-party window was targeted. Real `activate` was likewise not run because it intentionally takes foreground; its worker method compiled and was exercised only through the fake worker. Real `show` was exercised only on the own no-activate fixture, where it did not change foreground.
15. **Window lifecycle is foreground/best-effort.** `show` posts `ShowWindowAsync(SW_SHOWNOACTIVATE)` and cannot guarantee a provider honors background restoration; `activate` may be refused by Windows foreground-lock rules or fail if the target is hung/on another desktop; `FOREGROUND_DENIED` does not imply the restore request wasn't posted. Default window choice is based on one visibility/enumeration snapshot and deterministic order, not user intent. `show` and `activate` never use `SendInput`; application launch remains unavailable.
16. **Input activity is one combined, synthetic-inclusive, 32-bit tick and can be unavailable.** `GetLastInputInfo` does not separate keyboard from pointer input, so both published timestamps are the same conservative value. It includes injected input from this provider and other tools (including our own `SendInput` actions), so the sampler cannot tell the operator apart from automation; a host quiet gate may need to wait again after each own action. The worker compares the 32-bit `dwTime` with the low 32 bits of `GetTickCount64` via unsigned subtraction, which wraps correctly only for ages below `2^32` ms (~49.7 days); an idle interval at or beyond one full tick period can alias, and `dwTime == 0` is treated as never-measured rather than distinguishing boot-time input at exactly tick zero. `GetLastInputInfo` can fail on non-interactive/inaccessible desktops or while locked, which is surfaced as `INPUT_ACTIVITY_UNAVAILABLE`; Node timestamps are computed from its own clock after the reply and include worker/IPC latency as additional conservative age. Hosts must fail closed on sampler errors/unknown values and must not use this as a security oracle.

## Layout, build and tests

```
packages/computer-use-windows/
  package.json                 # @ih-neo/computer-use-windows, 0.1.0-dev.0, private
  tsconfig.json / tsconfig.build.json
  src/
    index.ts                   # public entry: createWindowsNativeCuaPort + option/port/activity types
    port.ts                    # NativeCuaPort, tokens, snapshot mapping, capabilities, lock probe, input-activity sampler, held-state mirror, input/UIA/lifecycle dispatch, disposal
    input.ts                   # NativeCall validation (including toggleMouse/sendKeyEvent), key/modifier/action allowlists and worker argument mapping (internal)
    worker-client.ts           # framed JSONL transport, mode-checked handshake, queue, timeouts, dispose-with-release lifecycle, error table
    worker.ps1                 # Neo-owned PowerShell + inline C# worker (ASCII; read-only default, activity op, guarded input/held tracking/actions source)
  scripts/copy-worker.mjs      # copies worker.ps1 into dist during build
  test/
    port.test.mjs              # 71 Vitest tests with Node fake worker; no OS calls
    fake-worker.mjs            # env/mode-driven fake protocol worker (lock states, activity, input/held tracking/release, UIA element and lifecycle requests)
    entrypoints.test.mjs       # 3 tests: built dist entry, declarations, worker copy, pack manifest, built read-only/input entry
    real-smoke.test.mjs        # opt-in real read-only smoke against own no-activate WinForms fixture
    real-element-smoke.test.mjs # opt-in real UIA element/background-show smoke against own no-activate fixture
    real-input-smoke.test.mjs  # opt-in own foreground WinForms input smoke; UNRUN in automated work
    fixtures/fixture.cs        # self-compiled no-activate read-only fixture
    fixtures/element-fixture.cs # self-compiled no-activate UIA element smoke fixture
    fixtures/input-fixture.cs  # self-compiled own foreground input smoke fixture
  README.md
```

```sh
pnpm --filter @ih-neo/computer-use-windows build   # tsc -p tsconfig.build.json && node scripts/copy-worker.mjs
pnpm --filter @ih-neo/computer-use-windows test    # default tests; all three opt-in real smokes are skipped
IH_CUA_WINDOWS_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test        # also run own-fixture real read-only smoke
IH_CUA_WINDOWS_ELEMENT_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test # also run own no-activate UIA element/show smoke
IH_CUA_WINDOWS_INPUT_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test  # opt-in attended desktop: briefly sends real input to own fixture only
```

Use Node.js 24 with its bin directory prepended to `PATH` for build/tests. `dist/` contains `index.js`, `port.js`, `input.js`, `worker-client.js` and declarations plus **`dist/worker.ps1`**. `files: ["dist"]`, `prepack` builds, and `publishConfig` points the packed entry at `dist/index.js` with `dist/index.d.ts` types. Workspace `exports` points at `src/index.ts`.

- The default port suite uses Node fake workers only and covers read-only capabilities/methods, dynamic lock tri-state (unlocked/locked/unknown/alternating/malformed/error), method restrictions, discovery/selection, opaque tokens, accessibility bounds/flags/payload checks (including missing/malformed snapshot IDs and provider indexes), screenshot sink/PNG validation, queue serialization, timeouts, handshakes, crashes/stderr sanitization, malformed/oversized frames, error-code allowlisting, disposal, stale tokens after replacement and core facade integration. The input suite additionally covers `allowInput` capabilities (20 methods) and mode handshake, system-only route rejection for background/missing/boolean-invalid requests, exact mapping of every supported method/argument including `toggleMouse`/`sendKeyEvent`, supported key names, always-system text/scroll, unsupported/invalid keys/modifiers/deltas/coords/gestures before worker contact, worker-side out-of-window rejection, worker failure allowlisting/sanitization, malformed acknowledgements, crash, timeout kill/no-retry/token invalidation, concurrent input serialization, opaque token validation and in-flight dispose. Core facade tests cover fail-closed `SESSION_LOCKED` for `null`/`true`, unlocked read-only flow, input-enabled flow gated by `requestSystemInput`/`beforeInput` (now including held toggle/key transitions through the facade), and denied-approval no-dispatch.
- Input-activity tests cover read-only and input-mode workers, `now - ageMs` conversion into equal `keyboardAt`/`pointerAt` timestamps, age `0` and `2^32-1` bounds, wrap-safe tick subtraction (`256 - 0xFFFFFED8` unsigned = 552), `ageMs: null`/never returning `{}`, sanitized `INPUT_ACTIVITY_UNAVAILABLE` and `NATIVE_OPERATION` error mapping, malformed/out-of-range payload rejection with worker survival, timeout kill/no retry, in-flight dispose cancellation, disposed refusal and non-Windows guard. Held-input tests cover capability order/freeze, exact `toggleMouse`/`sendKeyEvent` request params and VK aliases, route/direction/key/button validation before worker contact, worker-side duplicate/up-not-held rejection, transient gesture collisions, failed down not marking held, reverse-order multi-entry dispose release (buttons and keys interleaved), no release for an empty mirror, every release error/malformed/mismatched acknowledgement path rejecting sanitized `INPUT_RELEASE_FAILED` after worker exit, idempotent rejected dispose, release timeout/crash without hang/retry/replacement, residual reporting when the worker was lost to timeout/crash/replacement or was busy at dispose, and no release request after a failed down.
- Guarded UIA/lifecycle tests cover: capabilities/read-only refusal for all new methods; opaque ID ↔ worker snapshot/index mapping for all 17 action aliases and every element method; provider index decoupling after Node depth truncation; unknown action, non-empty `actionArguments` and malformed argument rejection before worker contact; new-snapshot, failed-read, cross-window, cross-handle and worker-replacement invalidation; malformed snapshot payloads; worker error allowlisting/sanitization for element and lifecycle codes; worker-side lock guard (`SESSION_LOCKED` for unknown/locked); malformed element/lifecycle acknowledgements; blocking element/lifecycle timeout kill/no-retry/token invalidation; in-flight element dispose; explicit and deterministic default window selection for `activate`/`show` (first non-minimized vs first visible), no-window errors and raw-only worker params; truthful `foregroundChanged` (`true`/`false`/`null`); and core facade dispatch of all four element actions plus `app.show()`/`app.activate()` without requesting system input.
- The real read-only smoke is gated by `IH_CUA_WINDOWS_SMOKE=1` and `win32`. It compiles `test/fixtures/fixture.cs` into a temporary uniquely named executable, launches that own fixture (no activation via `WS_EX_NOACTIVATE`), and drives only that executable path and window. It never enumerates, reads or captures user windows beyond the provider's ordinary `listApps` count, sends no input, and logs only counts/bounds/lock boolean plus an activity age (no timestamps/raw tick). It checks capabilities including the real observed lock state, the read-only `getInputActivity()` shape, discovery, window bounds, UIA tree, fresh snapshot IDs, PNG bytes/dimensions/non-uniform pixels, unsupported methods leave the fixture running, and disposes. Its temp directory is removed in `finally`.
- The real element smoke is gated separately by `IH_CUA_WINDOWS_ELEMENT_SMOKE=1` and `win32`. It compiles and launches only `test/fixtures/element-fixture.cs`, a `WS_EX_NOACTIVATE` / `ShowWithoutActivation` form that never activates or focuses itself. Through `allowInput: true` it exercises real `invoke` (button and checkbox Toggle fallback), `performAction('toggle')`, `setValue` (including non-ASCII/supplementary text), `selectText` in `select`/`before`/`after` modes, `TEXT_NOT_FOUND`, `READ_ONLY` on a read-only TextBox, `UNSUPPORTED_PATTERN` on a static Label and unsupported checkbox action, stale snapshot ID after a fresh read, and background `show` on its own no-activate window. It never calls `activate` or `SendInput`; it asserts the fixture remains alive and logs only boolean summary flags. Its temp directory is removed in `finally`.
- The real input smoke is gated separately by `IH_CUA_WINDOWS_INPUT_SMOKE=1` and `win32`, skipped by default, and **passed in the explicit opt-in run on 2026-12-18**. It compiles `test/fixtures/input-fixture.cs` into a temporary executable, launches only its own uniquely named fixture, and that fixture explicitly activates/focuses itself. It then drives only that fixture's executable/window through `allowInput: true` to verify a button click, Unicode `typeText` (including a surrogate pair), a modifier `pressKey`, held `toggleMouse` down/up and `sendKeyEvent` down/up on the fixture's own button/form, a post-input `getInputActivity()` age, plus acknowledgement of scroll/move/drag. It briefly takes foreground: run only on an attended unlocked desktop when that is acceptable. If foreground is not obtained, the provider refuses with `TARGET_NOT_FOREGROUND` rather than acting on another window.

### Evidence from the implementing run (Windows, interactive unlocked desktop)

Bundled Node `v24.22.3`, repository Vitest `3.2.7`, 2026-12-18:

- Default test suite (equivalent to `pnpm --filter @ih-neo/computer-use-windows test`): **74 passed, 3 skipped** (`port.test.mjs` 71, `entrypoints.test.mjs` 3; all three opt-in real smoke files skipped). The built-entry test also exercises `getInputActivity()` from the compiled dist entry and confirms the 20-method input capability count and exported `WindowsInputActivity` declarations.
- `IH_CUA_WINDOWS_ELEMENT_SMOKE=1` real element smoke against own no-activate fixture: passed on the real PowerShell input worker (`-Mode input`), which reported the 20-method capability set with `sessionLocked=false` (the new C# held-input/activity sources compiled; no real `SendInput` was sent):

```text
[cua-windows-element-smoke] sessionLocked=false invoke=true toggle=true setValue=true select=true before=true after=true unsupportedPattern=true readOnly=true textNotFound=true staleSnapshot=true backgroundShow=true foregroundTouched=false
```

- `IH_CUA_WINDOWS_SMOKE=1` real read-only smoke against own no-activate fixture: passed, with the real worker lock probe reporting `sessionLocked=false` and the same read-only capture/accessibility results as the prior milestone:

```text
[cua-windows-smoke] sessionLocked=false activityAgeMs=1635064 apps=6 fixtureWindows=1 bounds=366x239 axNodes=8
axRoles=window/titlebar/button/menubar/menuitem/text/edit ownButton=true
bounded=2 pngBytes=3382 screenshot=366x239 pngSamples=1380 pngDistinctColors=20
```

- The read-only smoke additionally called the real `getInputActivity()` sampler on the interactive unlocked desktop; it returned finite numeric `keyboardAt`/`pointerAt` fields and reported only the resulting age (above). Real worker handshake/compile for both default `read-only` and `allowInput: true` succeeded and reported the expected 6-method and 20-method capability sets with `sessionLocked=false` on this unlocked desktop. No real `SendInput` call and no real `activate` (foreground takeover) was made in automated work; real `show` was exercised only on the own no-activate fixture and did not change foreground.
- A non-intrusive probe against the real `-Mode input` worker (`ready()`, then `activity` and `releaseHeld` during a release-hook dispose with nothing held) returned `{ ageMs: <number> }` for activity and `{ dispatched: true, released: 0, remaining: 0 }` for release, then exited cleanly. No `SendInput` packet was emitted by that probe (`ReleaseHeld` returns before calling `SendInput` when the tracked list is empty).
- A validation-only probe against the real input worker and its own no-activate fixture dispatched `mouseMove`, `click` (with modifier array), `drag` (with modifier array) and `scroll` using out-of-window coordinates. All four reached the C# input validation path and returned sanitized `INVALID_ARGUMENT` before any foreground check or `SendInput` (no input was sent).
- `IH_CUA_WINDOWS_INPUT_SMOKE=1` **passed** on an attended, unlocked desktop against only its own temporary WinForms fixture: `[cua-windows-input-smoke] sessionLocked=false click=true typedUnits=7 key=true scroll=true move=true drag=true toggleMouse=true sendKeyEvent=true activityAgeMs=0` (1 test passed, ~2.3s). The test verified real button/down-up callbacks, Unicode text (`Hi é 😀`), Ctrl+Shift+K keys, scroll/move/drag acknowledgements, held toggle and raw key transitions released through protocol, and recent activity sampling. Finally it disposed the port, terminated the fixture and removed its temp directory; Lead verified zero leftover fixture processes or temp directories. This is real input delivery evidence only for that owned fixture, not third-party apps, UIPI/elevated targets or every DPI/layout.

This is one real-environment run against the package's own fixtures, not broad validation across third-party apps or other machines. Real foreground/held system input is now verified only against the package's own fixture; real foreground activation of third-party apps, elevated/UIPI targets, third-party screenshot fidelity and full UIA pattern/app coverage remain unverified and outside what the evidence claims.
