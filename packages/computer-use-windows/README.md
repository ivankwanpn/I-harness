# @ih-neo/computer-use-windows

**Status: experimental Windows milestone. Strictly read-only by default; guarded, system-only real input is opt-in with `allowInput: true`.** This independently packaged Neo native port for `@ih-neo/computer-use` discovers running applications, lists their windows, reads window geometry and UI Automation trees, captures PNG screenshots of an explicitly selected window, and probes the desktop lock state. With explicit opt-in it also exposes a deliberately narrow, self-releasing system-input surface. It is **not wired into production host flows yet**, has no REPL/tool/UI, has no launch, activation, foreground change, show/restore, window mutation, held-input or clipboard/paste operation, and is not a complete desktop-control provider.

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

await port.dispose() // idempotent; ends/kills the worker and waits for exit
```

### Opt-in input

```ts
const inputPort = createWindowsNativeCuaPort({
  allowInput: true,            // explicit opt-in; launches the worker with -Mode input
  inputTimeoutMs: 30000,       // bounded input dispatch deadline; expiry kills the worker
})

// The caller must put the target window in the foreground itself. This provider never activates.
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
```

`createWindowsNativeCuaPort(options?)` is synchronous and spawns nothing until the first operation. It returns a `WindowsNativeCuaPort`: every `NativeCuaPort` method from the core plus `dispose(): Promise<void>`. It can be passed directly as `createCua({ native: port, ... })`. `allowInput` does **not** claim `activate`, `show`, `launchApp`, held input or any background-input route.

### Options

| Option | Default | Meaning |
|---|---|---|
| `allowInput` | `false` | Must be a boolean if present. `true` opts in to the guarded, system-only input surface described below. Any other value throws `TypeError` synchronously. |
| `requestTimeoutMs` | `8000` | Handshake, lock-state probe and metadata/accessibility request deadline. Positive integer up to `600000`. On expiry the worker is killed. |
| `screenshotTimeoutMs` | `15000` | Deadline for a capture request. Same bounds. |
| `inputTimeoutMs` | `30000` | Deadline for one `dispatch` input request when `allowInput: true`. Same bounds. Validated even when input is disabled. On expiry the worker is hard-killed. |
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
    'mouseMove', 'click', 'drag', 'scroll', 'typeText', 'pressKey',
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

- `listWindows(appHandle)` returns visible top-level windows whose owning process executable path still matches the selected application. `windowId` is an opaque per-handle token (`winwindow.<session>.<serial>.<nonce>`); repeated calls reuse the token for the same HWND. `title` is omitted when empty and is bounded to 512 characters. A window token is valid only with the handle (and app) it was issued for; other handles get `STALE_WINDOW`.
- `windowSize(appHandle, windowId)` checks the token owner, then asks the worker for the HWND's physical outer bounds via `GetWindowRect`. The worker rechecks that the HWND still belongs to the selected executable path and requests per-monitor-v2 DPI awareness at startup (falling back to `SetProcessDPIAware`) before any drawing or UI Automation call. Only positive widths/heights are returned.
- `readAccessibility(appHandle, windowId, options)` is **window-scoped**. Calling it with `windowId === undefined` (app-level accessibility) rejects `UNSUPPORTED_METHOD`; the facade also refuses it because `appLevelAccessibility` is `false`.
  - The worker reads the Windows UI Automation control-view tree from `AutomationElement.FromHandle`, root at depth 0. Defaults: `maxElements: 250` (capped at `1000`), `maxDepth: 8` (capped at `32`). The Node wrapper enforces the same bounds again on the worker payload.
  - `truncated: true` means a traversal limit was hit or worker/Node text bounds trimmed content. `hasUnreadableElements: true` means a child property read or sibling enumeration failed after the root was readable; readable parts remain in the tree. An unreadable root or invalid/unreadable window gives `ACCESSIBILITY_UNAVAILABLE` or `WINDOW_NOT_FOUND`.
  - Node IDs are opaque pre-order IDs `ax.<session>.<snapshot-serial>.<index>`. Every read gets a new serial, even for the same window, so IDs from an earlier snapshot do not belong to the latest one. `showDiff` is accepted for contract compatibility but ignored; there is no diff mode.
- UI Automation calls have no internal per-call deadline; they are bounded by the Node request timeout, which stops the worker process. A hung provider therefore loses the worker and all its tokens.

### Screenshots

- `screenshot(appHandle, windowId)` requires `saveAttachment`; it captures only the validated target window. The worker uses `PrintWindow` with `PW_RENDERFULLCONTENT`, retrying once with flag `0` if that fails. It never uses `CopyFromScreen`, so it does not intentionally capture the occluding desktop.
- The worker rejects minimized windows (`IsIconic`), zero/degenerate sizes, sizes beyond 16384 per side or 67,108,864 pixels, oversized PNGs, and failed `PrintWindow` calls with `SCREENSHOT_UNAVAILABLE`. If the window rectangle changes during capture, it returns `WINDOW_CHANGED`. The capture bitmap is sized from the outer window rectangle, so a successful screenshot's `width`/`height` match `windowSize()` when geometry is unchanged.
- The worker encodes PNG in memory; Node validates base64, PNG signature, IHDR dimensions, dimension bounds and agreement between the reported and encoded size. Invalid output becomes `SCREENSHOT_INVALID`; the sink is not called. The sink receives a fresh `Uint8Array` plus dimensions. A thrown sink error, empty return or non-string return becomes `SAVE_ATTACHMENT_FAILED` without exposing the sink's error text. The package itself performs no file or attachment writes.

## Opt-in guarded system input (`allowInput: true`)

Input is **system-only** in this milestone. The worker uses only `user32.dll` `SendInput` with absolute mouse/relative wheel or virtual-key/Unicode keyboard packets. There is **no** `PostMessage`/`SendMessage` background-input fallback, no clipboard or paste, no `SetForegroundWindow`, `SetActiveWindow`, `ShowWindow`, launch or other window mutation, and no elevation helper.

### Route and authorization boundary

- `mouseMove`, `click`, `drag` and `pressKey` accept a `NativeCall` only when `useSystemInput === true`. `false` or omitted rejects `INPUT_ROUTE_UNSUPPORTED` before any worker request; a non-boolean value rejects `INVALID_ARGUMENT`. The provider never silently falls back to background input or to system input.
- `typeText` and `scroll` are always system input on DSH Windows. Their `NativeCall` shapes carry no route flag; the provider treats them as system input regardless of any extra field. Core/host input gates must gate them as system input before native dispatch.
- `toggleMouse`, `sendKeyEvent`, `paste`, `invoke`, `performAction`, `setValue`, `selectText` and unknown methods reject `UNSUPPORTED_METHOD` before the worker, even with `allowInput: true`. Held buttons/keys are deliberately not offered because a killed worker cannot reliably release them. `launchApp`, `activate` and `show` remain `UNSUPPORTED_METHOD` and never contact the worker.
- With `allowInput` false or omitted, every `dispatch` call rejects `UNSUPPORTED_METHOD` without evaluating the call or contacting the worker, exactly as in the read-only milestone.
- Opaque app handles and window tokens are validated before any input request. Only the raw HWND and selected executable path are sent to the worker, which rechecks same-session ownership (`IsWindow`, process path match) before input. Wrong handle/window pairs fail `STALE_APP`/`STALE_WINDOW`/`INVALID_ARGUMENT` locally.
- Core consent, system-input approval, policy blocking and input-gap/desktop-queue gates belong to the host/core layer and are outside this standalone provider. Passing a provider handle directly to `port.dispatch` bypasses those facade gates by design of the `NativeCuaPort` contract.

### Target validation, foreground and coordinates

Before **any** `SendInput` for a request, the worker:

1. Parses the HWND, rechecks `IsWindow` and that the current owning process executable path still equals the selected app path (same worker session); otherwise `WINDOW_NOT_FOUND`.
2. Rejects a minimized window (`IsIconic`) with `WINDOW_MINIMIZED`.
3. Reads current outer bounds with the same `GetWindowRect` geometry used by `windowSize` and `PrintWindow` screenshots. Bound targets must be finite window-local pixels inside that outer rectangle: Node rejects non-finite/negative values, values above `65535`, `elementId` targets and unresolved `relative` targets with `INVALID_ARGUMENT`; the worker rejects points outside the live rectangle with `INVALID_ARGUMENT` before input.
4. Validates the gesture arguments (button, count, modifiers, hold time, key/VK, wheel steps, text length) again in C# before any input.
5. Requires `GetForegroundWindow() == target HWND`; otherwise it rejects `TARGET_NOT_FOREGROUND` **without sending input**. The provider never activates or focuses the target. Foreground is checked again before each input step in multi-step sequences. Because `SendInput` is global, a focus change between the check and the system call is an unavoidable TOCTOU risk; foreground can also change mid-sequence. If it does, the worker stops further steps, attempts to release any keys/buttons it pressed, and reports `TARGET_NOT_FOREGROUND`.

On success the mapped physical screen pixel is `rect.Left + round(x)` / `rect.Top + round(y)` (the current outer-window top-left plus the window-local pixel). It is normalized into `0..65535` across the physical virtual desktop (`SM_XVIRTUALSCREEN`, `SM_YVIRTUALSCREEN`, `SM_CXVIRTUALSCREEN`, `SM_CYVIRTUALSCREEN`) and sent with `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`. The read-only worker class and the input worker class both request per-monitor-v2 DPI awareness (`SetProcessDpiAwarenessContext(-4)`, falling back to `SetProcessDPIAware`) in their static constructors before any drawing, UI Automation, bounds or input-coordinate use. There is no `SetThreadDpiAwarenessContext` or per-call re-awareness.

### Supported gestures

| Method | Accepted arguments | Worker behavior |
|---|---|---|
| `mouseMove` | `target: { x, y }`, `useSystemInput: true`. No `button`, `count` or `holdMs`. | Validates/foreground, sends one absolute move. Self-releasing: no held state. |
| `click` | `target: { x, y }`, `button: 'left' \| 'right' \| 'middle'`, `count: 1 \| 2`, `modifiers` (pointer set: `ctrl`/`control`, `alt`, `shift`, `win`, deduplicated), `holdMs` integer `0..5000`, `useSystemInput: true`. | Moves to target, presses deduplicated modifiers down in given order, then for each click count sends button down, optional bounded `holdMs` sleep, button up. Releases remaining modifiers in reverse order in `finally`; a held button is released in `finally`. `count: 2` sends two down/up pairs (Windows decides double-click classification by timing/rectangle). |
| `drag` | `from: { x, y }`, `to: { x, y }`, same `button`/`modifiers` set as `click`, `useSystemInput: true`. No hold or duration option. | Moves to `from`, presses modifiers, button down, then 12 linear interpolation steps from `from` to `to` (11 sleeps of 10 ms) with foreground checks and absolute moves, then button up and modifier releases in reverse. Button/modifiers are also released in `finally`. |
| `scroll` | `target: { x, y }`, `delta: { x, y }` with finite numbers. No route option. | Moves to target, then sends wheel notches. Vertical `delta.y` uses `MOUSEEVENTF_WHEEL` (positive = Windows positive wheel delta); horizontal `delta.x` uses `MOUSEEVENTF_HWHEEL` (positive = Windows positive horizontal delta). Each axis maps `sign(delta) * round(abs(delta) / 120)` notches, one notch = `WHEEL_DELTA` 120, maximum 100 notches per axis. Non-finite/non-number deltas, a nonzero delta whose rounded notch count is 0, either axis beyond 100 notches, zero on both axes, or delta magnitude above the limit reject `INVALID_ARGUMENT`. Vertical notches are sent before horizontal; successive notches within an axis are spaced 8 ms. |
| `typeText` | `text` non-empty string of at most 4096 UTF-16 code units. No route option. | For each UTF-16 code unit (including both halves of a surrogate pair) sends a `KEYEVENTF_UNICODE` key-down and key-up with `wScan` set to that code unit and `wVk` zero. No clipboard, no `VkKeyScan`, no layout translation, no implicit Enter/Tab for newlines. Control characters/line breaks may not produce text in a target. No keys are held; a foreground loss between units stops further typing and reports `TARGET_NOT_FOREGROUND` (already-typed prefix remains). |
| `pressKey` | `key` string (common DSH key name, case-insensitive), `modifiers` (keyboard set: `ctrl`/`control`, `alt`, `shift`; `win` is rejected for keyboard modifiers), `useSystemInput: true`. | Maps the key name to a virtual-key code in Node, deduplicates modifiers, then in the worker validates the VK against an independent allowlist. Presses modifiers down in given order, sends key down, key up, then releases remaining modifiers in reverse. Uses `MapVirtualKeyW(VK_TO_VSC)` for the scan code and `KEYEVENTF_EXTENDEDKEY` for extended keys. Cleanup in `finally` releases a held key/modifier. |

Unknown buttons/modifiers/keys and disallowed keyboard `win` reject `UNSUPPORTED_INPUT` before any input (Node rejects before the worker request). Wrong types/counts, `holdMs` outside `0..5000`, non-integer/unsafe counts, empty or oversized text, `win`/malformed modifier arrays, `elementId`/relative coordinates and non-finite coordinates reject `INVALID_ARGUMENT`. No caller-supplied string is copied into an error message.

**Supported `pressKey` key names** (case-insensitive; whitespace, `_` and `-` are ignored in multi-character names):

- Letters `a`–`z` / `A`–`Z`, digits `0`–`9`, function keys `F1`–`F24`, `numpad0`–`numpad9`, `numpadmultiply`, `numpadadd`, `numpadseparator`, `numpadsubtract`, `numpaddecimal`, `numpaddivide`.
- `enter`/`return`, `escape`/`esc`, `tab`, `space`/`spacebar`/`' '`, `backspace`/`back`, `delete`/`del`, `insert`/`ins`, `home`, `end`, `pageup`/`pgup`, `pagedown`/`pgdn`, `up`/`arrowup`, `down`/`arrowdown`, `left`/`arrowleft`, `right`/`arrowright`, `capslock`/`caps`, `numlock`, `scrolllock`, `printscreen`/`prtsc`/`prtscreen`, `pause`/`break`, `contextmenu`/`apps`/`menu`.
- `shift`, `ctrl`/`control`, `alt`, `win`/`meta`/`super`/`lwin` when used as the key itself.
- Unshifted US-layout punctuation keys: `-`/`minus`, `=`/`equal`/`equals`, `,`/`comma`, `.`/`period`/`dot`, `/`/`slash`, `` ` ``/`backtick`/`backquote`/`grave`/`tilde`, `[`/`leftbracket`/`bracketleft`, `\`/`backslash`, `]`/`rightbracket`/`bracketright`, `;`/`semicolon`, `'`/`quote`/`apostrophe`.

`pressKey` sends virtual-key transitions using the active keyboard layout; it is not a literal-character API. Shifted symbols such as `+`, `*`, `?`, `:`, `"` and uppercase punctuation are not key names here (`UNSUPPORTED_INPUT`); use `typeText` for literal characters or combine an unshifted key with the `shift` modifier. `win` is intentionally unavailable as a keyboard modifier, matching core policy; pointer gestures accept `win` as listed above. Unknown key names reject before any input.

### Acknowledgement, serialization and validation

- The Node client serializes every request through one queue; input tasks share that queue with read-only tasks, so only one worker request is in flight at a time. A worker handles requests synchronously in order.
- Every `SendInput` batch checks the returned count equals the exact number of packets submitted. Zero or partial acceptance rejects `INPUT_FAILED`. The real worker returns `{ dispatched: true, events: <positive integer> }` only after all expected batches were accepted by `SendInput`. Node requires `dispatched === true` and, when `events` is present, a positive safe integer; malformed/incomplete success frames reject `NATIVE_OPERATION`. (A minimal `{ dispatched: true }` from a fake worker is accepted as an acknowledgement.) Only then does `dispatch` resolve `{ dispatched: true }`.
- `dispatched: true` is evidence that Windows accepted input packets, **not** proof that the intended application effect happened. Observe the target again before continuing.
- Worker errors are mapped through a fixed allowlist; raw Win32 errors, target text, paths and desktop names never enter an error.

## Worker lifecycle, protocol and errors

- **Process and mode:** one persistent child at a time, launched lazily with `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File <worker.ps1> -Mode read-only|input` (`windowsHide: true`, no shell, no temp script). The bundled script defaults to `read-only` if invoked manually without `-Mode`; the port always passes the mode explicitly. In `read-only` mode only the read-only inline C# is compiled. In `input` mode the guarded input inline C# is appended and compiled too. The script is ASCII; non-ASCII text arrives as UTF-16 through JSON.
- **Readiness:** the first frame is `{"event":"ready","protocol":1,"input":false}` in read-only mode or `{"event":"ready","protocol":1,"input":true}` in input mode. Node requires `protocol === 1` and `input === allowInput`; missing/mismatched readiness stops the worker with `WORKER_PROTOCOL`. A failed compile/load exits non-zero before ready (`WORKER_EXITED`/`WORKER_START_FAILED`).
- **Framing:** UTF-8 JSON Lines over stdin/stdout. Requests are `{ id, method, params }`; replies are `{ id, ok: true, result }` or `{ id, ok: false, code }`. Stdout frames are bounded to 16 MiB; an oversized, malformed, unexpected-ID or premature frame stops the worker with `WORKER_PROTOCOL`. Stderr is discarded after bounded stream consumption and is never copied into an error. Error text is fixed per code; worker-supplied error messages are ignored and unknown worker codes collapse to `NATIVE_OPERATION`. Worker payloads are shape-checked before use.
- **Worker methods:** `listApps`, `listWindows`, `windowSize`, `readAccessibility`, `screenshot`, `lockState`, and only in input mode `mouseMove`, `click`, `drag`, `scroll`, `typeText`, `pressKey`. Read-only mode rejects input method names as `INVALID_ARGUMENT`; the Node port never sends them in read-only mode.
- **Serialization and timeouts:** one Node task runs at a time; a task starts/handshakes a worker if needed and may exchange one request. Metadata/AX/lock requests use `requestTimeoutMs`, screenshots use `screenshotTimeoutMs`, input dispatches use `inputTimeoutMs`. A timeout calls Node's `child.kill()` on the worker (hard process termination on Windows), rejects the in-flight call with `WORKER_TIMEOUT`, and never retries it. A crash/exit rejects with `WORKER_EXITED`; a spawn failure gives `WORKER_START_FAILED`.
- **Replacement and stale tokens:** each worker spawn increments a session. The next operation after a loss starts a new worker and clears all application tokens, app handles, window tokens and snapshot serials. Tokens from an earlier session then fail `STALE_APP` or `STALE_WINDOW` instead of being replayed against the replacement. Resolving or selecting the old app ID is rejected. An input rejected locally for `STALE_APP`/`STALE_WINDOW` is never mapped to a replacement worker.
- **Disposal:** `dispose()` is idempotent and returns the same cleanup promise. Queued/in-flight calls reject `DISPOSED`; an idle worker is ended through stdin EOF, an active or EOF-ignoring worker is killed; disposal waits for process exit (with a kill escalation). Later calls reject `DISPOSED`.

### Timeout, kill and partial-effect semantics

`SendInput` itself is a synchronous, non-cancellable OS call. The worker does not claim mid-`SendInput` cancellation. `inputTimeoutMs` is enforced by Node killing the worker process; it cannot recall packets already delivered. In particular:

- If the worker is killed between a key/button/modifier down and its matching up, or while `holdMs`/drag/wheel/typing is in progress, the OS input state may retain a pressed key or mouse button. The worker's `finally` cleanup only runs while the worker is alive. A killed worker cannot send releases.
- A timeout, `DISPOSED`, `WORKER_EXITED` or connection loss during an input therefore has **unknown outcome**: some or all events may already have been delivered, and cleanup may be incomplete. `WORKER_TIMEOUT` with the current message states the worker was stopped, not that no input occurred. The host must treat these as outcome-unknown (not "not dispatched") and observe/recover the desktop before continuing. No automatic retry is performed by Node.
- `INPUT_FAILED` from a mid-sequence `SendInput` mismatch also has unknown/partial effect; the worker attempts best-effort release of anything it tracked while still alive, but a failing injection path may also fail those releases.
- `TARGET_NOT_FOREGROUND` before the first step means no input packet was sent for that request. If foreground is lost after an earlier step (e.g. after moving/typing a prefix or pressing a modifier), the worker stops and best-effort releases tracked state; the earlier accepted packets remain. Release packets are global OS input and cannot be steered to a chosen window.
- The next deliberate operation after a loss starts a fresh worker with new tokens; that is replacement, not retry.

| Code | When |
|---|---|
| `WINDOWS_ONLY` | Any operation on a non-Windows platform. No worker is spawned. |
| `UNSUPPORTED_METHOD` | Read-only provider refuses dispatch and launch/activate/show; input-enabled provider refuses non-advertised methods (`toggleMouse`, `sendKeyEvent`, `paste`, `invoke`, `performAction`, `setValue`, `selectText`, unknown) and still refuses launch/activate/show/app-level accessibility. |
| `INVALID_ARGUMENT` | Bad argument shape/value at the port or worker boundary, malformed input arguments, out-of-window coordinates, unsupported wheel step magnitude, bad lock/operation payload, etc. |
| `INPUT_ROUTE_UNSUPPORTED` | Node-only rejection: `mouseMove`, `click`, `drag` or `pressKey` was requested without `useSystemInput: true`. No worker request, no fallback. |
| `TARGET_NOT_FOREGROUND` | Worker rejection: target HWND is not the strict foreground window (or lost foreground mid-sequence); input was stopped without activating anything. |
| `WINDOW_MINIMIZED` | Worker rejection: target window is minimized; no input was sent. |
| `INPUT_FAILED` | `SendInput` accepted fewer packets than expected, or virtual-desktop normalization was unavailable. Outcome may be partial/unknown. |
| `UNSUPPORTED_INPUT` | Unsupported key name/VK, button, modifier, or gesture combination, rejected before input. |
| `APP_NOT_FOUND` / `AMBIGUOUS_APP` / `STALE_APP` | Application resolution/selection result, including old-session app tokens or handles. |
| `STALE_WINDOW` / `WINDOW_NOT_FOUND` / `WINDOW_CHANGED` | Window token not valid for this handle/session, window/owner gone, or geometry changed during capture. |
| `ACCESSIBILITY_UNAVAILABLE` | The window root tree could not be read. Partial child failures use snapshot flags instead. |
| `SCREENSHOT_UNAVAILABLE` / `SCREENSHOT_INVALID` / `SCREENSHOT_SINK_UNAVAILABLE` / `SAVE_ATTACHMENT_FAILED` | Capture failed or rejected, payload failed validation, no sink configured, or sink failed/returned no attachment ID. |
| `WORKER_TIMEOUT` / `WORKER_EXITED` / `WORKER_START_FAILED` / `WORKER_PROTOCOL` / `WORKER_CLEANUP` | Worker lifecycle failures. During input, timeout/exit/cleanup failures mean outcome unknown. |
| `NATIVE_OPERATION` | Worker reported an unknown/error code or malformed payload not covered above. |
| `DISPOSED` | Port was disposed. During input, outcome unknown. |

`windowsError(code, message?)` in `worker-client.ts` exposes the provider-owned codes and fixed messages; the worker's reportable allowlist is a strict subset (no `INPUT_ROUTE_UNSUPPORTED`; unknown worker codes collapse to `NATIVE_OPERATION`).

## Honest limitations and risks

1. **Not wired into production.** This package is standalone; host consent, tool surface, persistence, attachment storage, authorization UI, input-gap/desktop-queue gates and outcome-unknown policy are outside it. No claim is made that a host enables or exposes it. Core currently fails closed unless the lock probe reports `sessionLocked === false`.
2. **Identity is executable path, not publisher authentication.** A file at the same path, renamed copies, shims or another process under the same path are not cryptographically distinguished. Windows ACLs/session boundaries decide what the worker can see; protected or elevated apps are simply skipped or unavailable. This is not a security boundary against a malicious local process.
3. **System input is intrusive and foreground-strict.** `SendInput` injects into the foreground desktop, not a target-specific message queue. Foreground must strictly be the target HWND at every check; the provider never activates or restores windows. A focus change between check and injection, desktop lock, secure desktop/UAC, screensaver, another desktop or a hung target can cause loss/redirection of events. `TARGET_NOT_FOREGROUND` is defensive; it cannot eliminate the OS-level race.
4. **UIPI / integrity levels block input.** A non-elevated or lower-integrity worker cannot inject into a higher-integrity/elevated foreground window; Windows may reject or partially drop packets. The provider does not elevate and maps failed/partial acceptance to `INPUT_FAILED`, but a blocked target may also show misleading acknowledgement limits. Raw-input-only games and some protected surfaces may ignore `SendInput` even when accepted. There is no guarantee any application processes the event.
5. **Foreground/gate timing and partial effects.** `holdMs` is limited to `5000` ms; drag is a fixed 12-step/10 ms interpolation with no caller duration; wheel is at most 100 notches per axis and horizontal wheel support depends on the target application handling `WM_MOUSEHWHEEL`. A timeout hard-kills the worker and may leave held input or deliver only a prefix. Host must treat killed/timed-out/disposed/errored input as potentially partial or outcome-unknown and never blindly retry. There is no mid-call cancellation or rollback.
6. **DPI/multi-monitor mapping is Win32 and awareness-dependent.** Physical pixels rely on Windows honoring per-monitor-v2 awareness; mixed-DPI, per-app compatibility overrides or unusual virtual-desktop layouts can produce different bounds or rounding. Absolute coordinates use the virtual desktop metrics captured at send time; window movement/resizing between facade resolution and dispatch is not locked. A window that moved without resizing is mapped using current bounds; a resized window may place old local coordinates differently. Coordinates outside the live outer rectangle reject before input.
7. **Keyboard is virtual-key/layout based, text is UTF-16-unit based.** `pressKey` supports only the documented key names and active layout; shifted symbols, dead keys, IME composition, AltGr and arbitrary Unicode key names are not synthesized. `typeText` sends one Unicode packet pair per UTF-16 code unit including surrogate halves; some targets/UIs may not assemble supplementary characters, line breaks or control characters, and there is no clipboard workaround. Text is not a key command; use `pressKey` for Enter/Tab/accelerators.
8. **Screenshot fidelity is PrintWindow-dependent.** GPU-accelerated, DirectComposition, protected/DRM, layered or some UWP/packaged windows may render blank/black, partial, or refuse capture; minimized windows are rejected. Only target-window content is requested, never desktop compositing. There is no cursor capture, animation, OCR or pixel normalization. The 16 MiB frame / 11 MiB PNG caps reject very large captures.
9. **Accessibility is Windows UI Automation control-view only.** The tree may be sparse, lazy, slow, or unavailable for custom-drawn apps, and control names/roles are provider-defined. Only limits and partial-read flags are reported; no diff mode, pattern invocation, app-level tree or cross-window snapshot is implemented. Large names are truncated and flagged.
10. **Discovery is visible windows only in this desktop session.** Apps without a titled visible top-level window, background services and other desktops/sessions are absent. There is no installed-app catalog, launch target, icon, AUMID or publisher lookup.
11. **Lock state is a point-in-time desktop-name comparison, not a security oracle.** Only `false` confirms the active input desktop is the worker's own desktop. `true` is limited to positively named secure lock/logon desktops; access-denied/name-lookup failures or other desktop differences are reported `null` (unknown), never guessed. Races with locking/unlocking, secure prompts, disconnected sessions and non-interactive window stations remain; core must keep failing closed on `true`/`null`.
12. **Worker is a separate process, not a sandbox.** The read-only worker runs target UI Automation/capture in its own process to contain hangs; the opt-in input worker can synthesize system input. `Add-Type` and `.NET` startup are outside this package's control. The protocol bounds frames/memory growth and kills offending workers, but a compromised local environment is out of scope. In read-only mode the input inline C# is not compiled, but the script file itself contains the guarded input source.
13. **Sensitive content.** Application names, executable paths, window titles, accessibility names and screenshots are returned to the caller/model through the core facade. Desktop names from the lock probe are never returned. Consent, redaction and any model guidance are host responsibilities.
14. **Real input was not live-verified in the automated implementing run.** Fake-worker tests cover routing, mapping, rejection, validation, timeouts, disposal and sanitization; the real PowerShell worker was compiled/handshaken in both modes and the existing real read-only smoke passed. The optional own-fixture `IH_CUA_WINDOWS_INPUT_SMOKE=1` test was only compile-checked and deliberately left unrun because it must briefly take the user's foreground and synthesize real input. Do not treat that smoke as evidence until an operator runs it on an attended unlocked desktop.

## Layout, build and tests

```
packages/computer-use-windows/
  package.json                 # @ih-neo/computer-use-windows, 0.1.0-dev.0, private
  tsconfig.json / tsconfig.build.json
  src/
    index.ts                   # public entry: createWindowsNativeCuaPort + option/port types
    port.ts                    # NativeCuaPort, tokens, validation, capabilities, lock probe, input dispatch, disposal
    input.ts                   # NativeCall validation, key/modifier mapping and worker argument mapping (internal)
    worker-client.ts           # framed JSONL transport, mode-checked handshake, queue, timeouts, lifecycle, error table
    worker.ps1                 # Neo-owned PowerShell + inline C# worker (ASCII; read-only default, guarded input source)
  scripts/copy-worker.mjs      # copies worker.ps1 into dist during build
  test/
    port.test.mjs              # 42 Vitest tests with Node fake worker; no OS calls
    fake-worker.mjs            # env/mode-driven fake protocol worker (lock states + input requests)
    entrypoints.test.mjs       # 3 tests: built dist entry, declarations, worker copy, pack manifest, built read-only/input entry
    real-smoke.test.mjs        # opt-in real read-only smoke against own no-activate WinForms fixture
    real-input-smoke.test.mjs  # opt-in own foreground WinForms input smoke; UNRUN in automated work
    fixtures/fixture.cs        # self-compiled no-activate read-only fixture
    fixtures/input-fixture.cs  # self-compiled own foreground input smoke fixture
  README.md
```

```sh
pnpm --filter @ih-neo/computer-use-windows build   # tsc -p tsconfig.build.json && node scripts/copy-worker.mjs
pnpm --filter @ih-neo/computer-use-windows test    # default tests; both real smokes are skipped
IH_CUA_WINDOWS_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test        # also run own-fixture real read-only smoke
IH_CUA_WINDOWS_INPUT_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test  # opt-in attended desktop: briefly sends real input to own fixture only
```

Use Node.js 24 with its bin directory prepended to `PATH` for build/tests. `dist/` contains `index.js`, `port.js`, `input.js`, `worker-client.js` and declarations plus **`dist/worker.ps1`**. `files: ["dist"]`, `prepack` builds, and `publishConfig` points the packed entry at `dist/index.js` with `dist/index.d.ts` types. Workspace `exports` points at `src/index.ts`.

- The default port suite uses Node fake workers only and covers read-only capabilities/methods, dynamic lock tri-state (unlocked/locked/unknown/alternating/malformed/error), method restrictions, discovery/selection, opaque tokens, accessibility bounds/flags/payload checks, screenshot sink/PNG validation, queue serialization, timeouts, handshakes, crashes/stderr sanitization, malformed/oversized frames, error-code allowlisting, disposal, stale tokens after replacement and core facade integration. The input suite additionally covers `allowInput` capabilities and mode handshake, system-only route rejection for background/missing/boolean-invalid requests, exact mapping of every supported method/argument, supported key names, always-system text/scroll, unsupported/invalid keys/modifiers/deltas/coords/gestures before worker contact, worker-side out-of-window rejection, worker failure allowlisting/sanitization, malformed acknowledgements, crash, timeout kill/no-retry/token invalidation, concurrent input serialization, opaque token validation and in-flight dispose. Core facade tests cover fail-closed `SESSION_LOCKED` for `null`/`true`, unlocked read-only flow, input-enabled flow gated by `requestSystemInput`/`beforeInput`, and denied-approval no-dispatch.
- The real read-only smoke is gated by `IH_CUA_WINDOWS_SMOKE=1` and `win32`. It compiles `test/fixtures/fixture.cs` into a temporary uniquely named executable, launches that own fixture (no activation via `WS_EX_NOACTIVATE`), and drives only that executable path and window. It never enumerates, reads or captures user windows beyond the provider's ordinary `listApps` count, sends no input, and logs only counts/bounds/lock boolean. It checks capabilities including the real observed lock state, discovery, window bounds, UIA tree, fresh snapshot IDs, PNG bytes/dimensions/non-uniform pixels, unsupported methods leave the fixture running, and disposes. Its temp directory is removed in `finally`.
- The real input smoke is gated separately by `IH_CUA_WINDOWS_INPUT_SMOKE=1` and `win32`, skipped by default, and was **not run** during implementation. It compiles `test/fixtures/input-fixture.cs` (compilation was checked without launching), launches only its own uniquely named fixture, and that fixture explicitly activates/focuses itself. It then drives only that fixture's executable/window through `allowInput: true` to verify a button click, Unicode `typeText` (including a surrogate pair) and a modifier `pressKey`, plus acknowledgement of scroll/move/drag. It briefly takes foreground: run only on an attended unlocked desktop when that is acceptable. If foreground is not obtained, the provider refuses with `TARGET_NOT_FOREGROUND` rather than acting on another window.

### Evidence from the implementing run (Windows, interactive unlocked desktop)

Bundled Node `v24.22.3`, repository Vitest `3.2.7`, 2026-12-18:

- Default `pnpm --filter @ih-neo/computer-use-windows test`: **45 passed, 2 skipped** (`port.test.mjs` 42, `entrypoints.test.mjs` 3; both opt-in smoke files skipped).
- `IH_CUA_WINDOWS_SMOKE=1` real read-only smoke against own no-activate fixture: passed, with the real worker lock probe reporting `sessionLocked=false` and the same read-only capture/accessibility results as the prior milestone:

```text
[cua-windows-smoke] sessionLocked=false apps=5 fixtureWindows=1 bounds=366x239 axNodes=8
axRoles=window/titlebar/button/menubar/menuitem/text/edit ownButton=true
bounded=2 pngBytes=3382 screenshot=366x239 pngSamples=1380 pngDistinctColors=20
```

- Real worker handshake probe for both default `read-only` and `allowInput: true` compiled successfully and reported the expected capability sets with `sessionLocked=false` on this unlocked desktop. No real `SendInput` call was made in automated work.
- A validation-only probe against the real input worker and its own no-activate fixture dispatched `mouseMove`, `click` (with modifier array), `drag` (with modifier array) and `scroll` using out-of-window coordinates. All four reached the C# input validation path and returned sanitized `INVALID_ARGUMENT` before any foreground check or `SendInput` (no input was sent).
- `IH_CUA_WINDOWS_INPUT_SMOKE=1` was **not executed**. Its fixture compiled under Windows PowerShell 5.1; the smoke remains unverified on a live desktop and is not evidence of real input delivery.

This is one real-environment run against the package's own fixture, not broad validation across third-party apps or other machines. Real system-input delivery, foreground behavior, third-party screenshot fidelity and UIA completeness remain unverified here and are explicitly outside what the automated evidence claims.
