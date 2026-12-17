# @ih-neo/computer-use-windows

**Status: experimental, read-only Windows milestone.** This is a new, independently packaged Neo native port for `@ih-neo/computer-use`. It discovers running applications, lists their windows, reads window geometry and UI Automation trees, and captures PNG screenshots of an explicitly selected window. It is **not wired into production host flows yet**, has no REPL/tool/UI, and is not a complete desktop-control provider.

The read-only worker is Neo-owned PowerShell + inline C#. Its safety shape (bounded framing, serialized work, worker replacement and capability gating) was informed by the DSH `cua-windows` reference (`v0.3.0-rc.2` and the installed rc.3 concept), but this package does not port or copy DSH binaries, the native helper, REPL, tools or UI.

## Requirements

- **Windows only**, interactive desktop session, non-elevated is sufficient for same-integrity apps. On any other platform every operation rejects with `WINDOWS_ONLY`.
- **Windows PowerShell 5.1 x64** (`powershell.exe`), `.NET Framework 4.8`, and the `UIAutomationClient`, `UIAutomationTypes` and `System.Drawing` assemblies. The worker loads them via `Add-Type`; no prebuilt binary is shipped and no script is written to disk.
- Node.js 24 or newer. The runtime dependency is only `@ih-neo/computer-use` (public contracts and `NativeError`).

## Usage

```ts
import { createWindowsNativeCuaPort } from '@ih-neo/computer-use-windows'

const port = createWindowsNativeCuaPort({
  requestTimeoutMs: 8000,      // handshake, discovery, bounds and accessibility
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

`createWindowsNativeCuaPort(options?)` is synchronous and spawns nothing until the first operation. It returns a `WindowsNativeCuaPort`: every `NativeCuaPort` method from the core plus `dispose(): Promise<void>`. It can be passed directly as `createCua({ native: port, ... })`.

### Options

| Option | Default | Meaning |
|---|---|---|
| `requestTimeoutMs` | `8000` | Handshake and metadata/accessibility request deadline. Positive integer up to `600000`. On expiry the worker is killed. |
| `screenshotTimeoutMs` | `15000` | Deadline for a capture request. Same bounds. |
| `saveAttachment` | none | `(input: { png: Uint8Array; width: number; height: number }) => string \| Promise<string>`. Receives validated PNG bytes and returns a non-empty durable attachment ID. Without it, `screenshot()` rejects `SCREENSHOT_SINK_UNAVAILABLE` before contacting the worker. |
| `workerScript` | bundled `worker.ps1` next to the module | Worker entry point override. A `.ps1` file is launched through PowerShell; any other file is launched as `powershellPath ?? process.execPath` followed by the script path. The latter is the test seam for Node fake workers. |
| `powershellPath` | `powershell.exe` (or `process.execPath` for a non-`.ps1` worker) | PowerShell/launcher executable override. |

Invalid options throw `TypeError` synchronously. Handlers are sanitized `NativeError`s from `@ih-neo/computer-use`.

## Capabilities and supported operations

```ts
{
  platform: 'windows',
  methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
  appLevelAccessibility: false,
  systemInput: false,
  keyboard: [],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
  sessionLocked: null, // unknown: lock state is not probed; host owns that check
}
```

`getCapabilities()` starts the worker and waits for its handshake first, so a missing/broken PowerShell environment fails the capability query instead of advertising methods that cannot run. The returned object is frozen. `getApp` and `getState` are facade-level names; the native port implements them through `resolveApp`/`selectApp` and `listApps`.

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
- `windowSize(appHandle, windowId)` checks the token owner, then asks the worker for the HWND's physical outer bounds via `GetWindowRect`. The worker rechecks that the HWND still belongs to the selected executable path and requests per-monitor-v2 DPI awareness at startup (falling back to `SetProcessDPIAware`). Only positive widths/heights are returned.
- `readAccessibility(appHandle, windowId, options)` is **window-scoped**. Calling it with `windowId === undefined` (app-level accessibility) rejects `UNSUPPORTED_METHOD`; the facade also refuses it because `appLevelAccessibility` is `false`.
  - The worker reads the UI Automation control-view tree from `AutomationElement.FromHandle`, root at depth 0. Defaults: `maxElements: 250` (capped at `1000`), `maxDepth: 8` (capped at `32`). The Node wrapper enforces the same bounds again on the worker payload.
  - `truncated: true` means a traversal limit was hit or worker/Node text bounds trimmed content. `hasUnreadableElements: true` means a child property read or sibling enumeration failed after the root was readable; readable parts remain in the tree. An unreadable root or invalid/unreadable window gives `ACCESSIBILITY_UNAVAILABLE` or `WINDOW_NOT_FOUND`.
  - Node IDs are opaque pre-order IDs `ax.<session>.<snapshot-serial>.<index>`. Every read gets a new serial, even for the same window, so IDs from an earlier snapshot do not belong to the latest one. `showDiff` is accepted for contract compatibility but ignored; there is no diff mode.
- UI Automation calls have no internal per-call deadline; they are bounded by the Node request timeout, which stops the worker process. A hung provider therefore loses the worker and all its tokens.

### Screenshots

- `screenshot(appHandle, windowId)` requires `saveAttachment`; it captures only the validated target window. The worker uses `PrintWindow` with `PW_RENDERFULLCONTENT`, retrying once with flag `0` if that fails. It never uses `CopyFromScreen`, so it does not intentionally capture the occluding desktop.
- The worker rejects minimized windows (`IsIconic`), zero/degenerate sizes, sizes beyond 16384 per side or 67,108,864 pixels, oversized PNGs, and failed `PrintWindow` calls with `SCREENSHOT_UNAVAILABLE`. If the window rectangle changes during capture, it returns `WINDOW_CHANGED`. The capture bitmap is sized from the outer window rectangle, so a successful screenshot's `width`/`height` match `windowSize()` when geometry is unchanged.
- The worker encodes PNG in memory; Node validates base64, PNG signature, IHDR dimensions, dimension bounds and agreement between the reported and encoded size. Invalid output becomes `SCREENSHOT_INVALID`; the sink is not called. The sink receives a fresh `Uint8Array` plus dimensions. A thrown sink error, empty return or non-string return becomes `SAVE_ATTACHMENT_FAILED` without exposing the sink's error text. The package itself performs no file or attachment writes.

### Not implemented: input and window mutation

`launchApp`, `activate`, `show` and `dispatch` always reject `UNSUPPORTED_METHOD` on Windows. They never contact the worker. Every `invoke`, `performAction`, `setValue`, `selectText`, `mouseMove`, `click`, `toggleMouse`, `drag`, `scroll`, `typeText`, `paste`, `pressKey` and `sendKeyEvent` call reaches the port only through `dispatch`, so all are refused. There is **no** `SendInput`, clipboard access, foreground change, window show/restore, launch, activation, drag, scroll or typing code in the worker or wrapper. Because those methods are omitted from capabilities, the core facade refuses them before native dispatch. Direct port calls are refused as well.

## Worker lifecycle, protocol and errors

- **Process:** one persistent child at a time, launched lazily with `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File <worker.ps1>` (`windowsHide: true`, no shell, no temp script). The worker loads the assemblies, compiles the inline C# helper with `Add-Type`, then emits `{"event":"ready","protocol":1}` as its first protocol frame. A failed load exits non-zero.
- **Framing:** UTF-8 JSON Lines over stdin/stdout. Requests are `{ id, method, params }`; replies are `{ id, ok: true, result }` or `{ id, ok: false, code }`. Stdout frames are bounded to 16 MiB; an oversized, malformed, unexpected-ID or premature frame stops the worker with `WORKER_PROTOCOL`. Stderr is discarded after bounded stream consumption and is never copied into an error. Error text is fixed per code; worker-supplied error messages are ignored and unknown worker codes collapse to `NATIVE_OPERATION`. Worker payloads are shape-checked before use.
- **Serialization and timeouts:** one Node task runs at a time; a task starts/handshakes a worker if needed and may exchange one request. A timeout drops the worker, rejects the in-flight call with `WORKER_TIMEOUT`, and never retries it. A crash/exit rejects with `WORKER_EXITED`; a spawn failure gives `WORKER_START_FAILED`.
- **Replacement and stale tokens:** each worker spawn increments a session. The next operation after a loss starts a new worker and clears all application tokens, app handles, window tokens and snapshot serials. Tokens from an earlier session then fail `STALE_APP` or `STALE_WINDOW` instead of being replayed against the replacement. Resolving or selecting the old app ID is rejected.
- **Disposal:** `dispose()` is idempotent and returns the same cleanup promise. Queued/in-flight calls reject `DISPOSED`; an idle worker is ended through stdin EOF, an active or EOF-ignoring worker is killed; disposal waits for process exit (with a kill escalation). Later calls reject `DISPOSED`.

| Code | When |
|---|---|
| `WINDOWS_ONLY` | Any operation on a non-Windows platform. No worker is spawned. |
| `UNSUPPORTED_METHOD` | Read-only milestone refuses launch/activate/show/dispatch or app-level accessibility. |
| `INVALID_ARGUMENT` | Bad argument shape or value at the port boundary. |
| `APP_NOT_FOUND` / `AMBIGUOUS_APP` / `STALE_APP` | Application resolution/selection result, including old-session app tokens or handles. |
| `STALE_WINDOW` / `WINDOW_NOT_FOUND` / `WINDOW_CHANGED` | Window token not valid for this handle/session, window/owner gone, or geometry changed during capture. |
| `ACCESSIBILITY_UNAVAILABLE` | The window root tree could not be read. Partial child failures use snapshot flags instead. |
| `SCREENSHOT_UNAVAILABLE` / `SCREENSHOT_INVALID` / `SCREENSHOT_SINK_UNAVAILABLE` / `SAVE_ATTACHMENT_FAILED` | Capture failed or rejected, payload failed validation, no sink configured, or sink failed/returned no attachment ID. |
| `WORKER_TIMEOUT` / `WORKER_EXITED` / `WORKER_START_FAILED` / `WORKER_PROTOCOL` / `WORKER_CLEANUP` | Worker lifecycle failures. |
| `NATIVE_OPERATION` | Worker reported an error or malformed payload not covered above. |
| `DISPOSED` | Port was disposed. |

## Honest limitations and risks

1. **Not wired into production.** This package is standalone; host consent, tool surface, persistence, attachment storage and authorization UI are outside it. No claim is made that a host enables it.
2. **Identity is executable path, not publisher authentication.** A file at the same path, renamed copies, shims or another process under the same path are not cryptographically distinguished. Windows ACLs/session boundaries decide what the worker can see; protected or elevated apps are simply skipped or unavailable. This is not a security boundary against a malicious local process.
3. **Screenshot fidelity is PrintWindow-dependent.** GPU-accelerated, DirectComposition, protected/DRM, layered or some UWP/packaged windows may render blank/black, partial, or refuse capture; minimized windows are rejected. Only target-window content is requested, never desktop compositing. There is no cursor capture, animation, OCR or pixel normalization. DPI/multi-monitor behavior depends on Windows honoring the requested awareness mode; mixed-DPI or compatibility settings may produce different bounds. The 16 MiB frame / 11 MiB PNG caps reject very large captures.
4. **Accessibility is Windows UI Automation control-view only.** The tree may be sparse, lazy, slow, or unavailable for custom-drawn apps, and control names/roles are provider-defined. Only limits and partial-read flags are reported; no diff mode, pattern invocation, app-level tree or cross-window snapshot is implemented. Large names are truncated and flagged.
5. **Discovery is visible windows only in this desktop session.** Apps without a titled visible top-level window, background services and other desktops/sessions are absent. There is no installed-app catalog, launch target, icon, AUMID or publisher lookup.
6. **Lock state is not probed.** `sessionLocked` is always `null` (unknown). The core facade treats only `true` as locked; a host must decide how to handle a locked/non-interactive desktop. Operations may then fail with sanitized worker errors.
7. **Worker is a separate process, not a sandbox.** The worker runs untrusted target UI Automation in its own process to contain hangs; `Add-Type` and `.NET` startup are outside this package's control. The protocol bounds frames/memory growth and kills offending workers, but a compromised local environment is out of scope.
8. **Sensitive content.** Application names, executable paths, window titles, accessibility names and screenshots are returned to the caller/model through the core facade. Consent and redaction are host responsibilities.

## Layout, build and tests

```
packages/computer-use-windows/
  package.json                 # @ih-neo/computer-use-windows, 0.1.0-dev.0, private
  tsconfig.json / tsconfig.build.json
  src/
    index.ts                   # public entry: createWindowsNativeCuaPort + option/port types
    port.ts                    # NativeCuaPort, tokens, validation, screenshot sink, disposal
    worker-client.ts           # framed JSONL transport, queue, timeouts, lifecycle, error table
    worker.ps1                 # Neo-owned read-only PowerShell + inline C# worker (ASCII)
  scripts/copy-worker.mjs      # copies worker.ps1 into dist during build
  test/
    port.test.mjs              # 23 Vitest tests with Node fake worker; no OS calls
    fake-worker.mjs            # env-driven fake protocol worker
    entrypoints.test.mjs       # 2 tests: built dist entry, declarations, worker copy, pack manifest
    real-smoke.test.mjs        # opt-in real smoke against own temp WinForms fixture
    fixtures/fixture.cs        # self-compiled no-activate fixture
  README.md
```

```sh
pnpm --filter @ih-neo/computer-use-windows build   # tsc -p tsconfig.build.json && node scripts/copy-worker.mjs
pnpm --filter @ih-neo/computer-use-windows test    # default tests; real smoke is skipped
IH_CUA_WINDOWS_SMOKE=1 pnpm --filter @ih-neo/computer-use-windows test   # also run own-fixture real smoke on Windows
```

- `dist/` contains `index.js`, `port.js`, `worker-client.js` and declarations plus **`dist/worker.ps1`**. `files: ["dist"]`, `prepack` builds, and `publishConfig` points the packed entry at `dist/index.js` with `dist/index.d.ts` types. Workspace `exports` points at `src/index.ts`.
- The fake-worker suite uses Node fake workers only and covers capability/method restrictions, discovery/selection, opaque tokens and cross-handle rejection, accessibility bounds/flags/payload checks, screenshot sink/PNG validation, queue serialization, timeouts (including a separate screenshot timeout), handshake timeout, crashes/stderr sanitization, malformed/oversized frames, error-code allowlisting, disposal (idle, in-flight, EOF-ignoring), stale tokens after worker replacement, and core facade integration. Because the port's platform guard is compiled per instance, fake-worker tests run on Windows (`describe.skip` elsewhere); the non-Windows guard is tested by stubbing `process.platform` and checking no worker was spawned.
- The real smoke test is gated by `IH_CUA_WINDOWS_SMOKE=1` and `win32`. It compiles `test/fixtures/fixture.cs` into a temporary uniquely named executable, launches that own fixture (no activation via `WS_EX_NOACTIVATE`), and drives only that executable path and window. It never enumerates, reads or captures user windows beyond the provider's ordinary `listApps` count, sends no input, and logs only counts/bounds. It checks discovery, window bounds, UIA tree (including an own labeled button and `maxElements` truncation), fresh snapshot IDs, PNG bytes/dimensions, decodes the PNG with `System.Drawing` to confirm non-uniform pixels, verifies unsupported methods leave the fixture running, and disposes. Its temp directory is removed in `finally`.

### Smoke evidence from the implementing run (Windows, interactive desktop)

Run with the bundled Node 24.22.3 + repository Vitest 3.2.7 on 2026-12-17:

```text
[cua-windows-smoke] apps=5 fixtureWindows=1 bounds=366x239 axNodes=8
axRoles=window/titlebar/button/menubar/menuitem/text/edit ownButton=true
bounded=2 pngBytes=3382 screenshot=366x239 pngSamples=1380 pngDistinctColors=20
```

This is one real-environment run against the package's own fixture, not broad validation across third-party apps or other machines. System screenshot fidelity and UIA completeness for arbitrary apps remain unverified and are explicitly out of scope for this milestone.
