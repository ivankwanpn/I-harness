# @ih-neo/test-artifacts

Both archive operations accept an optional `maxBytes` for the complete uncompressed tar. An over-budget archive is discarded before publication. During dependency import, `acceptRunner` can reject the observed runner metadata before the installed packages are written. The host uses these options to enforce the selected verifier’s own format and size requirements.

Create uncompressed POSIX ustar/PAX archives for isolated native test verification. The package uses Node.js 24 built-ins and performs filesystem I/O and hashing. The consuming verifier controls extraction and execution.

```js
import { exportTestSource, importTestDependencies } from '@ih-neo/test-artifacts'

const sourceArchive = await exportTestSource({ source, directory, signal })
const dependencyArchive = await importTestDependencies({
  installRoot,
  packageDir: 'packages/example',
  inputs,
  directory,
  signal,
})
```

Both async functions return `{ file, sha256, bytes, entries }`. The file is an absolute path directly inside the caller's directory, named `<sha256>.tar`. The SHA-256 and byte count cover the complete archive, including tar headers and padding. The entry count covers files, directories, and symlinks, excluding PAX control records. Archive order and metadata are deterministic. The filesystem backing the cache must support hard links for exclusive atomic publication of completed files. Published archives are read-only, and reuse verifies the existing regular file against its expected length and digest. An abort observed before publication or an error during creation removes staging files.

## Snapshot source

Pass the Git Workspace `contentSource` for the selected revision, or supply the equivalent `{ revision, files, unsupported, skippedNames?, metadata?, visit }` contract. The exporter expects regular blobs, safe repository-relative paths, and a complete listing. The visitor receives ordered batches of paths and synchronous `begin(path, gitOid, size)`, `data(Buffer)`, and `end()` callbacks, plus `done()` to signal termination. Blob data is written with backpressure and checked against its full SHA-1 or SHA-256 Git blob OID. The Git Workspace visitor applies its own byte limit per Git batch, and the exporter bounds the number of paths per call. There is no total repository path or byte limit.

When `metadata(path)` is present, each blob must match its OID and size and have Git mode `100644` or `100755`. Standalone visitors without this method get archive mode `0644`. Source paths which cannot be represented safely, skipped names, and unsupported entries such as Git symlinks and submodules cause the export to fail.

## Prepared dependencies

Supply an operator-prepared, Linux-compatible checkout as `installRoot`. Use `.` for the root `packageDir`, or a repository-relative workspace directory. Pass the same complete list of `{ path, oid }` records used for the selected snapshot's dependency fingerprint. The importer verifies every listed file against its Git blob OID. It requires the root and selected `package.json` and a listed lockfile at the selected package or an ancestor. Keep the prepared tree quiescent during import. The importer checks file identity and metadata before and after reading and rechecks the observed tree before publication.

The archive contains actual `node_modules` directories under the root and under project directories identified by the supplied manifests. It skips Git internals, conventional credential and configuration dotfiles, package-manager bookkeeping that can contain local paths, and common build caches inside `node_modules`. Other package files are captured as installed, so prepare the tree with only dependency data you intend to include. Filesystem hard-linked regular files become ordinary archive entries. Links are checked against the captured paths and recorded as relative symlinks. Targets can be installed dependency entries or project roots identified by the supplied snapshot manifests. The importer resolves links component by component against observed paths. This supports WSL DrvFS links even when Win32 cannot follow them directly. Internal Windows directory junctions are projected to relative targets. An unresolved target causes a failure that identifies the link and missing component by checkout-relative path. Project source is supplied by the source archive, and the guest must confirm project link targets against that snapshot before creating links.

The importer looks for Vitest starting at the selected package's captured `node_modules` and walks up to the root. It verifies the installed package's name, version, and conventional package-owned `vitest.mjs` bin. The result includes the actual repository-relative `entry`, `vitestVersion`, and canonical `packageDir`. Executable file modes are preserved. ELF files and shebang scripts also get execute bits, with a `bin` and `.bin` fallback on Windows where POSIX mode bits may be unavailable.

The dependency proof establishes which installed bytes were observed and which manifests, lockfiles, and other supplied inputs match the selected snapshot. It does not establish npm provenance or certify the installed tree's platform compatibility. Preparing the install and selecting its complete proof are caller responsibilities.

### Optional platform evidence

Pass `collectPlatformEvidence: true` to include `platformEvidence` on the returned dependency artifact. This adds no tar entries and leaves the tar bytes, digest and `acceptRunner` argument unchanged. Omit the option to keep the original result shape.

The evidence has `schema: 1`, a name-sorted `requirements` array and an `unresolved` count. The importer uses the selected package’s Git-verified `dependencies` and `devDependencies`, excluding optional overrides and peer-only declarations, plus the actual Vitest runner. It follows the nearest captured `node_modules` and already resolved links. It never loads a package or runs a probe.

Each requirement contains the dependency name and any recognized `os`, `cpu` and `libc` lists, preserving negations. A direct dependency with a single unambiguous `.node` main can also have `native.format` (`elf`, `pe`, `mach-o` or `unknown`) and, for ELF, a numeric `native.machine`. The importer checks only the first 64 KiB of that entry during archiving. It skips JavaScript dispatchers and does not infer requirements from bundled variants or transitive packages.

The header checks recognize ELF shared objects, PE DLLs and thin Mach-O bundles or shared libraries. Truncated headers, unsupported architectures and contradictory fields yield `unknown` without a machine number. Explicit package constraints remain available. Header evidence alone cannot establish that Node can load the addon.

`unresolved` counts each dependency with missing, invalid or ambiguous evidence once, plus one if the selected manifest cannot be interpreted. Evidence manifests over 1 MiB are skipped. Ordinary packages with no platform declarations or native main contribute no requirement. Unknown evidence does not block import. Proof, runner and filesystem integrity checks still apply. Consumers decide compatibility.

## Verification

Run the shared cases with Node using `node --test` from the package directory, or with the repository Vitest config using `pnpm exec vitest run packages/test-artifacts/test` from the checkout root. The FIFO case reports a skip when the platform or scratch filesystem cannot create FIFOs. Tests require Python 3 for streaming tar inspection. They use `py -3` on Windows and `python3` elsewhere. Set `TEST_ARTIFACTS_PYTHON` to override the executable and `TEST_ARTIFACTS_TMPDIR` to choose an existing scratch directory.
