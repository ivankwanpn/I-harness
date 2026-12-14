# @ih-neo/typescript-check

Verify a captured Git proposal with TypeScript 5.9.3. The caller selects the revision and config, and supplies the repository root for installed dependency lookup.

```ts
import { checkTypeScript } from '@ih-neo/typescript-check'

const source = await proposal.contentSource(signal, revision)
const result = await checkTypeScript({
  source,
  workspace: repositoryRoot,
  project: 'packages/example/tsconfig.json',
  signal,
  onStage: (stage, detail) => showProgress(stage, detail?.workerThreadId),
})
```

`checkTypeScript(options)` resolves to a `TypeScriptCheckReceipt`. The `TypeScriptSnapshot` port supplies `revision`, `files`, `unsupported`, optional `skippedNames`, and `visit(paths, sink, signal)`. The sink receives `begin(path, version, size)`, `data(bytes)`, `end()`, and exposes `done()`. The receipt names the exact source revision. The default config is `tsconfig.json` at the workspace root. An explicit project path selects a snapshot config file or a snapshot directory containing `tsconfig.json`.

- `status: 'completed'` means the compiler returned a result. Check `ok` for success. Compiler errors, including configuration and resolution errors, set `ok: false`.
- `status: 'blocked'` means the receipt contains an issue with the input, snapshot, supported compiler behavior, dependency access or worker. Partial compiler diagnostics may accompany a blocked receipt.
- `status: 'aborted'` carries the supplied revision and `ok: false`. Abort stops the worker and signals any active snapshot visit. The injected visit must settle after its own I/O cleanup. The check waits for the visit and the worker's exit before returning.
- The stage observer receives `snapshot` and `checking`. The `checking` event includes `detail.workerThreadId`. Every receipt from a started worker includes `worker: { threadId, exitCode }`. A normal worker exit has code zero, including after completed checks with TypeScript diagnostics.

Compiler diagnostics carry TypeScript's numerical code, category and text. Diagnostics with a source span include a file and one-based line and column. The receipt counts distinct snapshot source files loaded by checked programs, including imports and declaration inputs. Each project records its direct reference config paths, whether TypeScript ran a program for that config, and its snapshot file count. A solution container with only references has `checked: false`. The count excludes bundled libraries, installed source files, and declarations generated during the check.

## Compiler inputs

A single project follows `tsc --noEmit -p` semantics. A config with references uses TypeScript's forced solution build, including its composite and reference validation. The worker keeps generated declaration outputs in memory for downstream projects and discards other outputs, including incremental state. Config input matching uses the pinned compiler's own matcher. An import can bring in a file excluded from initial input globs.

Project source and metadata come from the Git snapshot. The worker indexes snapshot names, batches compiler-selected root files, and requests exact blobs for configs and other reads on demand. The limits are 16 MiB per requested blob and 128 MiB across requested blobs. Unselected files consume no blob budget.

The worker uses the pinned standard libraries and reads installed dependency files and metadata under the workspace's `node_modules`, including nested pnpm stores. A local package link into the workspace resolves against snapshot files, including its `package.json`. Parent and global dependency directories are outside the lookup boundary. Dependency links escaping the workspace block the check when encountered.

The receipt's `dependencies: { fileCount, sha256 }` records distinct installed files read through project resolution. It hashes the UTF-8 JSON array of pairs `[workspaceRelativePath, SHA256(fileBytes)]` sorted by path with `/` separators. Project imports of `typescript` and installed `@typescript/lib-*` replacements count toward this inventory. Built-in library fallback reads, including their package metadata, come from the worker's pinned compiler and are excluded even when that compiler is installed inside the checked workspace. Git blobs are identified by the snapshot revision. Before publishing a compiler receipt, the worker revalidates observed dependency paths, metadata, directory listings, and file bytes. Observed changes block the check. Installed dependencies remain live inputs.

Missing imports and explicit type packages produce the compiler's ordinary errors such as TS2307 or TS2688. TypeScript applies the project's settings for implicit types, JavaScript, `skipLibCheck` and diagnostic suppression. The worker treats dependency JavaScript as text and uses the packages already installed.

Required Git symlinks and submodules, unrepresentable snapshot paths, project plugins, effective `noCheck`, tracked Plug-and-Play loaders, and out-of-workspace config input paths produce blocked receipts. Root globs enumerate the snapshot.

## Semantic symbol references

```ts
import { findTypeScriptReferences } from '@ih-neo/typescript-check'

const result = await findTypeScriptReferences({
  source,
  workspace: repositoryRoot,
  project: 'packages/example/tsconfig.json',
  file: 'packages/example/src/catalog.ts',
  line: 12,
  column: 8,
  includeDeclaration: false,
  signal,
  onStage: (stage, detail) => showProgress(stage, detail?.workerThreadId),
})
```

`findTypeScriptReferences(options: TypeScriptReferencesOptions)` resolves to a `TypeScriptReferencesReceipt`. It uses the same snapshot, project selection, dependency inventory, stage events, and worker cancellation as `checkTypeScript`. The caller provides the abort signal and can attach a deadline. A snapshot visit in progress must settle after abort cleanup before the query returns.

Supply the exact workspace-relative snapshot path with `/` separators. The source must be a TS or JS file loaded by the selected config. Lines and columns start at one and count UTF-16 code units in decoded source, with the BOM removed. The line's end position is valid and line terminators do not count toward its columns. Returned spans use the same coordinates and an exclusive end. The caller maps spans to the original Git bytes.

- The receipt has `status`, `revision`, `config`, `compilerVersion`, `locations`, and `issues`. It may include `dependencies: { fileCount, sha256 }` after dependency inventory and `worker: { threadId, exitCode }` after a worker starts.
- `completed` means the query ran against the selected program. Each location is `{ path, line, column, endLine, endColumn }`. Locations come from snapshot-owned files, are deduplicated by path and span, and are ordered by path, start, then end. An empty array is valid when no bound symbol or eligible references are found.
- `blocked` carries an empty `locations` array and issues of shape `{ code, message, file? }`. Codes are `input`, `snapshot`, `unsupported`, `dependency`, and `worker`. Reported TypeScript errors are included as `input` issues with a `TS<number>:` message prefix when a compiler diagnostic is available.
- `aborted` carries empty `locations` and `issues` arrays.

The query follows the pinned TypeScript language service's symbol scopes. An export may include references through several import aliases, while querying a local alias follows that alias binding. Passing `includeDeclaration: false` removes declaration spans, including local alias declarations. Ordinary comments and strings are excluded from symbol matches. A quoted property name can participate when TypeScript binds it to a symbol.

A completed reference query returns `projects` and `checkedFiles`. The selected config names the root of the declared graph. Each config reports its direct references and how many tracked source files its program inspected. Solution containers have `checked: false`. The top-level file count counts each original path once, even when multiple programs use it.

The worker uses each project's own compiler options, resolves TypeScript declaration outputs to their original snapshot sources, and follows compiler-bound reference positions between projects. Compatible services share the compiler's document registry. The worker releases completed services and performs no filesystem writes. A leaf config covers its own declared dependencies. A solution that includes a consumer can find uses in that consumer. The caller chooses that scope. Unlisted siblings, tests and excluded files may contain additional uses.

Invalid config or syntax, missing inputs, cyclic graphs, unresolved module links and ambiguous source bindings block the query with no partial locations. Bundled `outFile` declarations and consumers that disable source redirects can also prevent reliable attribution to original text. Ordinary semantic type errors do not by themselves prevent navigation. See [TypeScript project references](https://www.typescriptlang.org/docs/handbook/project-references.html) and [the upstream cross-project reference search](https://github.com/microsoft/TypeScript/blob/v5.9.3/src/server/session.ts).

`selectTypeScriptProjects(files, file)` ranks config paths from a supplied snapshot, including named variants. It first checks a standard root config, then standard ancestor configs. A unique ancestor-local named variant can be selected automatically. Ambiguity leaves `defaultProject` null. Explicit callers can still supply a custom config path. This pure helper performs no I/O and does not infer which files belong to a compiler program. `TYPESCRIPT_SNAPSHOT_LIMITS` exposes the file and total byte limits used by the public worker so hosts can align their own materialization.

## Semantic symbol rename previews

```ts
import { planTypeScriptRename } from '@ih-neo/typescript-check'

const result = await planTypeScriptRename({
  source,
  workspace: repositoryRoot,
  project: 'tsconfig.json',
  file: 'packages/example/src/catalog.ts',
  line: 12,
  column: 8,
  newName: 'unitPrice',
  signal,
  onStage: (stage, detail) => showProgress(stage, detail?.workerThreadId),
})
```

`planTypeScriptRename(options: TypeScriptRenameOptions)` resolves to a `TypeScriptRenameReceipt`. It uses the same snapshot, config selection, dependency inventory, stage events, and cancellation as the reference API. The receipt includes `status`, `revision`, `config`, `compilerVersion`, `newName`, `issues`, and `edits`. It includes `oldName` when a plan has reached verification and `projects` and `checkedFiles` on completion. Receipts may include `dependencies` and `worker`.

- `completed` contains a verified preview. Each `TypeScriptRenameEdit` is exactly `{ path, line, column, endLine, endColumn, oldText, newText }`. Input and output use one-based UTF-16 coordinates, exclusive ends, and decoded original text with the leading BOM removed. Edits are sorted by path and range, with identical spans deduplicated. `oldText` is the exact source substring to check before applying an edit. `newText` can include syntax such as `price: unitPrice` or `unitPrice as price`. When the original programs had eligible semantic errors, `baselineErrorCount` counts those errors per project and sums the counts. The same diagnostic in two projects counts twice.
- `blocked` includes issues and an empty `edits` array. Invalid identifiers, unchanged names, module names and paths, external declarations, missing inputs, unsupported graphs, and spans that cannot be confirmed all block. Config, syntax, project-loading and module-link failures still block. Existing semantic errors and their related locations must be attributable to captured source spans, clear of edits, and leave the relevant bindings verifiable.
- `aborted` has empty `edits` and `issues`. As with checks and references, an active snapshot visit must settle after abort cleanup before the caller receives a receipt.

A completed preview also carries `symbolKind` and `warningCodes: TypeScriptRenameWarningCode[]`. `symbolKind` is the pinned compiler's `getRenameInfo(...).kind` at the original file and position. The warning codes describe evidence from the verified edits. An empty array means neither condition was observed.

| Warning code | Evidence and scope |
| --- | --- |
| `exported-name` | In at least one selected program, a source file's module export table identifies the old name at an edited declaration or property. The proposed table identifies the new name at the replacement token in that same file. This includes named re-export specifiers and compiler-recognized CommonJS export properties. Exactly this code carries the companion field `exportedDeclaration: true`. Its omission leaves other ways the symbol might be public unknown. |
| `runtime-name` | A plain name replacement edits a non-ambient class or implemented function-like declaration, or a name TypeScript identifies as supplying the JavaScript name of an anonymous initializer. The class constructor or function object's `.name` may change. Actual consumers, instance properties, and build-tool transformations require separate verification. |

For example, renaming `export class CatalogFault` yields both codes. Renaming the local binding in `import { CatalogFault as LocalFault }` can leave the exported name and class implementation intact, yielding an empty array. Renaming only the outward name in a re-export can yield `exported-name` on its own. An exported module name can affect consumers outside the selected graph even when every selected project type-checks.

The worker uses TypeScript 5.9.3's `getRenameInfo` and `findRenameLocations` with prefix and suffix text enabled and ordinary comment and string matching disabled. Compiler-bound quoted properties can participate. The worker applies exactly the compiler's replacements to a disposable in-memory view, checks the resulting programs, and compares declaration bindings at edited locations and occurrences of the old and new names. This catches common collisions and type-valid lexical capture. The worker follows matching compiler rename spans between projects and requires each selected program loading an edited file to confirm those spans and replacements. [TypeScript 5.9.3 rename API](https://github.com/microsoft/TypeScript/blob/v5.9.3/src/services/types.ts), [VS Code TypeScript rename provider](https://github.com/microsoft/vscode/blob/main/extensions/typescript-language-features/src/languageFeatures/rename.ts)

The worker compares semantic errors separately for each selected program. It maps original spans into proposed coordinates and matches by path, full span, code, category, complete message chain, and related information. An unchanged unrelated error can stay, including when preceding edits shift its coordinates. A new error, or an existing error whose diagnostic identity changes, blocks the preview.

The selected config is the root of the inspected graph. Select a solution containing downstream consumers to include them. Unlisted consumers, excluded files, and users outside the workspace are outside the preview. The compiler can miss relationships involving dynamic property keys, reflection, `any`, unchecked JavaScript, or diagnostic suppression. Binding checks can also conservatively reject otherwise valid cases, including compiler spans that lack verifiable syntax or bindings. The preview provides no guarantee of runtime or public API compatibility. It performs no filesystem writes and loads no compiler plugins.

## Build and portable assets

From this package, run `npm run build` and `npm test` with the Neo toolchain. Source execution on Node 24 requires the files under `src/` in the same relative layout. The compiled entry is `dist/index.js`, with the worker and its supporting modules alongside. The manifest points published consumers to `dist/index.d.ts` for types. The only production dependency is the full `typescript@5.9.3` package, including its `lib/*.d.ts` library files. Keep the worker entry and compiler files available on disk.

## Primary references

- ZCode builds a TypeScript program over a virtual file map and reports source positions. This package uses the same compiler-host boundary for a Git snapshot and the standard compiler's diagnostic formatting. [ZCode virtual compiler host](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/dynamic-workflow/src/compiler/compile.ts#L87-L160)
- OpenCode locates TypeScript by resolving it from the workspace for its LSP server. Here the worker loads the package's pinned compiler and resolves the proposal's dependencies from the workspace. [OpenCode v1.19.0 TypeScript server](https://github.com/anomalyco/opencode/blob/v1.19.0/packages/opencode/src/lsp/server.ts#L115-L143)
- TypeScript provides config parsing and traversal, no-emit program diagnostics, and solution-builder validation. This package adapts those interfaces to the snapshot and declaration overlay. [TypeScript v5.9.3 CLI](https://github.com/microsoft/TypeScript/blob/v5.9.3/src/compiler/executeCommandLine.ts), [solution builder](https://github.com/microsoft/TypeScript/blob/v5.9.3/src/compiler/tsbuildPublic.ts)
