# @ih-neo/test-catalog

Inspect npm-style test scripts and fingerprint the tracked files that affect a prepared dependency install. All three functions work on caller-supplied data. The catalog does not read the workspace, resolve binaries, load a Vitest config, or launch processes.

## Public API

| Function | Result |
| --- | --- |
| `inspectTestScripts(manifestText, packageDir = '.')` | A `TestScriptInspection` with the canonical package directory, the manifest name or `null`, and `TestScript` entries sorted by script name. |
| `identifyTestInputs(files)` | A sorted, deduplicated array of exact repository-relative install metadata paths selected from a tracked file inventory. |
| `testInputFingerprint(inputs)` | A lowercase SHA-256 hex digest of the selected paths and their full Git object IDs. Pass `readonly TestInput[]`, with `path` and `oid` on each entry. |

Import functions and types from `@ih-neo/test-catalog`.

```ts
import {
  inspectTestScripts,
  identifyTestInputs,
  testInputFingerprint,
  type TestInput,
} from '@ih-neo/test-catalog'

const catalog = inspectTestScripts(
  JSON.stringify({ name: '@example/ui', scripts: { test: 'vitest run ./specs' } }),
  'packages/ui',
)
// catalog.scripts[0] has supported: true, projects: [], filters: ['specs']

function fingerprintSnapshot(trackedBlobs: ReadonlyMap<string, string>): string {
  const inputs: TestInput[] = []
  for (const path of identifyTestInputs(trackedBlobs.keys())) {
    inputs.push({ path, oid: trackedBlobs.get(path)! })
  }
  return testInputFingerprint(inputs)
}
```


### Script inspection

Entries preserve the declared script name and exact command. Test-related name segments (`test`, `tests`, `vitest`) and scripts that invoke Vitest qualify, including aliases such as `smoke` and recognizable package-manager wrappers. Matching `pre` and `post` lifecycle companions are listed as unsupported. A test with a declared companion is also unsupported because starting Vitest directly would omit the companion.

The grammar accepts `vitest`, optional `run` directly after it, positional relative path filters, one `--config`, and repeated `--project` values. Long options accept a separate value or an equals sign. Use single or double quotes around whole arguments or equals-form values with spaces. Leading `./` prefixes are removed from paths, and a filter’s trailing slash is preserved. Project selectors are literal names. The host can use the structured config, projects and filters for a one-shot Vitest invocation.

A config path may use parent segments if it stays within the repository at every step and avoids reserved paths. For example, a script in `packages/book` can use `--config ../../vitest.config.ts`. The returned config keeps its package-relative spelling except for leading `./` prefixes. The host joins it with `packageDir` to get the canonical repository-relative path for the guest. Positional filters still stay within the package.

Wrappers, shell setup, substitutions, chained commands, other subcommands and extra flags receive a displayable `reason` and empty structured arguments. Invalid JSON, duplicate JSON keys or a manifest without a scripts object yields an empty script list. A non-string test script is returned with an empty `command` and a reason. An unsafe package directory throws `TypeError`.

### Prepared install inputs

Pass tracked paths as Git-style relative paths with forward slashes. Selection covers workspace `package.json` files, npm, pnpm, Yarn and Bun lockfiles, workspace and package-manager config, patches under `patches/`, tracked package tarballs, and Yarn Zero-Installs metadata, cache ZIPs, plugins and releases. Dependency trees, dependency stores, Git internals, unsafe paths and ordinary source files are skipped. This is path-based discovery. A patch or other local artifact stored at a custom path outside these conventions cannot be inferred from the inventory alone.

For Bun, include the full Git blob OID of each tracked `bun.lock` (text) and `bun.lockb` (binary). Both count when they coexist, even alongside lockfiles from other package managers. Use the original bytes without decoding or normalizing line endings. The dependency importer checks that the selected package or an ancestor has a lockfile.

Fingerprinting expects the same path spelling used by discovery. It rejects unsafe or unrecognized paths, duplicates, and abbreviated or invalid OIDs. It hashes UTF-8 JSON of `[path, lowercaseOid]` pairs sorted by path using JavaScript code-unit order. A change to the tracked metadata set, a path, or its object ID changes the fingerprint.

## Build and test

With Neo’s development tools available, run `pnpm build` and `pnpm test` from this directory. `pnpm pack` runs the build and produces an archive with the Node 24 ESM entry and TypeScript declarations. The package has zero external runtime dependencies.
