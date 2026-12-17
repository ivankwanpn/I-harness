import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const desktop = fileURLToPath(new URL('../', import.meta.url))
const receiptName = 'portable-receipt.json'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const json = async (file) => JSON.parse(await readFile(file, 'utf8'))
export async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

const releaseVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/
export const installerHashLimitBytes = 32 * 1024 * 1024

function matchReleaseVersion(version) {
  assert.equal(typeof version, 'string', 'Expected a release version string')
  const match = releaseVersionPattern.exec(version)
  assert(match, 'Expected x.y.z with an optional semantic prerelease suffix: ' + version)
  return match
}

/** Parse a semver release string into its display, numeric core and Windows quad forms. */
export function parseReleaseVersion(version) {
  const match = matchReleaseVersion(version)
  const parts = [match[1], match[2], match[3]]
  assert(
    parts.every((part) => Number(part) <= 65535),
    'Version components exceed the Windows numeric version range',
  )
  return { version, core: parts.join('.'), quad: [...parts, '0'].join('.') }
}

/** Compare numeric x.y.z cores only; prerelease identifiers intentionally do not lower a core. */
export function compareReleaseCores(left, right) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  return 0
}

/**
 * Compare two release versions using semantic-version precedence, including
 * numeric prerelease identifiers (rc.2 < rc.3, rc.9 < rc.10) and the rule that
 * a stable release is newer than a prerelease with the same numeric core.
 */
export function compareReleaseVersions(left, right) {
  const a = matchReleaseVersion(left)
  const b = matchReleaseVersion(right)
  for (let i = 1; i <= 3; i += 1) {
    const x = Number(a[i])
    const y = Number(b[i])
    if (x !== y) return x < y ? -1 : 1
  }
  const aPre = a[4]
  const bPre = b[4]
  if (aPre === undefined || bPre === undefined) {
    if (aPre === bPre) return 0
    return aPre === undefined ? 1 : -1
  }
  const aParts = aPre.split('.')
  const bParts = bPre.split('.')
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i += 1) {
    const x = aParts[i]
    const y = bParts[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const nx = BigInt(x)
      const ny = BigInt(y)
      if (nx !== ny) return nx < ny ? -1 : 1
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

export function validateName(name) {
  assert(typeof name === 'string' && name.length > 0, 'Empty payload path')
  for (const part of name.split('/')) {
    assert(/^[-\w. @+()[\]$]+$/.test(part) && !/[. ]$/.test(part), 'Invalid payload path: ' + name)
    assert(!/^(?:aux|con|prn|nul|lpt[0-9]|com[0-9])(?:\.|$)/i.test(part), 'Reserved device name')
  }
  assert(!/^(?:uninstall\.exe|\.ih-neo-install\.ini)(?:\/|$)/i.test(name), 'Reserved installer file')
}

export async function inspectApplication(appDir, version) {
  const base = await realpath(appDir)
  const manifest = await json(path.join(base, receiptName))
  assert.equal(manifest.format, 1)
  assert.equal(manifest.version, version)
  assert.equal(manifest.source.version, version)
  assert.equal(manifest.source.dirty, false, 'Build the portable from committed sources')
  assert.match(manifest.source.commit, /^[0-9a-f]{40}$/)
  assert.equal(manifest.node.platform, 'win32')
  assert.equal(manifest.node.arch, 'x64')
  assert.equal(manifest.payloadSha256, sha(JSON.stringify(manifest.files)))
  const files = new Map()
  const names = new Set()
  const directories = new Set()
  let total = 0
  for (const item of manifest.files) {
    validateName(item.path)
    const key = item.path.toLowerCase()
    assert(!names.has(key) && key !== receiptName, 'Duplicate payload entry')
    names.add(key)
    files.set(item.path, item)
    total += item.bytes
  }
  assert.equal(total, manifest.bytes)
  for (const file of [
    'I-Harness.exe',
    'resources/app/package.json',
    'resources/app/cli.mjs',
    'resources/app/src/worker.ps1',
    'resources/node/node.exe',
  ])
    assert(files.get(file)?.bytes, 'Missing required file ' + file)
  const seen = new Set()
  // Walk real directories. Do not open a filename obtained solely from the receipt.
  async function visit(folder) {
    for (const dirent of await readdir(folder, { withFileTypes: true })) {
      const absolute = path.join(folder, dirent.name)
      const name = path.relative(base, absolute).split(path.sep).join('/')
      validateName(name)
      const info = await lstat(absolute)
      if (info.isDirectory() && !info.isSymbolicLink()) {
        directories.add(name)
        await visit(absolute)
      } else {
        assert(info.isFile() && !info.isSymbolicLink(), 'Unexpected filesystem entry: ' + name)
        if (name === receiptName) continue
        const expected = files.get(name)
        assert(expected, 'Untracked file in the application: ' + name)
        assert.equal(info.size, expected.bytes, name)
        assert.equal(await sha256File(absolute), expected.sha256, 'File mismatch: ' + name)
        seen.add(name)
      }
    }
  }
  await visit(base)
  assert.equal(seen.size, files.size, 'Missing payload files')
  assert.equal((await json(path.join(base, 'resources/app/package.json'))).version, version)
  const receipt = path.join(base, receiptName)
  const payload = [...files.keys(), receiptName].sort()
  return {
    base,
    version: manifest.version,
    payload,
    files,
    directories: [...directories].sort(),
    total: total + (await lstat(receipt)).size,
    layout: sha(JSON.stringify(payload)),
    payloadId: manifest.payloadSha256,
    receiptSha256: await sha256File(receipt),
    source: manifest.source,
  }
}

function safePath(file) {
  const absolute = path.resolve(file)
  assert(
    /^[A-Za-z]:\\/.test(absolute) && !/[$"%\r\n]/.test(absolute),
    'Choose a local path without NSIS metacharacters',
  )
  return absolute
}
async function compiler(override) {
  const places = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  // NSIS also installs a forwarder above Bin. Await the compiler itself so
  // staging files stay in place through the final compression and CRC pass.
  const candidates = override
    ? [override]
    : places.flatMap((p) => [
        path.join(p, 'NSIS', 'Bin', 'makensis.exe'),
        path.join(p, 'NSIS', 'makensis.exe'),
      ])
  for (const candidate of candidates) {
    const exe = safePath(candidate)
    if (!(await lstat(exe).catch(() => null))?.isFile()) continue
    const version = (await run(exe, ['/VERSION'], { windowsHide: true })).stdout.trim()
    assert(/^v?3\.\d+/.test(version), 'NSIS 3 required')
    return { exe, version }
  }
  throw Error('Install NSIS 3 or supply the full path with --nsis')
}

// Reconstruct the published inventories from this build before allowing any
// migration. Setup never uses an on-disk marker as a source of file paths.
const retiredHashes = {
  'shared-BGDZPUXW.mjs': 'def5fc1e4204895cb5304fb9cfc8dddf18f1a8c8ff425d844dd36c6c7dc27bce',
  'shared-EPE4EQOA.mjs': '5c57841909fdbb56ed08adb2c86f38de874cea8b947b55fea892639efb9a19f9',
  'shared-TAS3XOIW.mjs': '8a9c876ac74b01ea0b7782a2b49e0047db73ea2cb1b6bbdce986427595ee9d95',
  'shared-BW33JB4G.mjs': 'ad368d45bb42b9392a332b24f65790e6443aa29ffa93c2655c863ac44bce0b13',
  'shared-WZ5AJLZV.mjs': 'ffc9e9b36f99ef7c2cd83c7671e20ce0ce29e649a076e4a191ff1daee51a93c1',
  'shared-IP6B6MWQ.mjs': 'f2483b5cd80a9b4288e6c1efbdf218eafe673c52dec09f329eb22ddad5396c4d',
  'shared-LACX25Q5.mjs': '1db8bd5e808ac878a38d3cb965e7688628bcddb3004e4d6dbd3be12d1115c59a',
  'shared-QTCIZYZL.mjs': '6de943ce29b17e3bed8bda6b2c10d6e5cf383a875f1fbbb1e5e2c02b6e6e0155',
  'shared-UKZBWDVI.mjs': '97040e90d16cd501a718d52dba7807934786ab512cf6938476f80d9b7c80230b',
  'shared-YHDJGDBY.mjs': '456826388de2b9750470dac48ee075c7ec3fc2154d41a0919b2a9d276bd162d7',
  'shared-NNKKNOKH.mjs': '7bcc2dc1b0e1e4df9543a189a1dfc8a534a49fdb1ea35c6b1edc4a674b233da2',
  'shared-GJJ3GSE4.mjs': '6bd77afd14b8c5419c91e9ff1527e08b77d3ce689a20ee9578d0107646abb3f0',
  'shared-XDTILVK4.mjs': '2f5434a4e47258777b68201615f3471afddaffbfd67269e83f4443452a23d7a1',
  'shared-AHTACFRF.mjs': 'bc6481e904ac0e134227140d558940397ddc4aa5752f47311b39d09685d18038',
  'shared-4W4CRSNW.mjs': '753f4041124ba4ff1fe685a7425e49c2e33beba8bcad39499fa5416139108ca9',
  'shared-7MDOCIKR.mjs': '89981243bdddf6aca016c4b05c492cb7efa828bbe61bff0e3029309b8d379903',
  'shared-KN4S2XFC.mjs': '3355867c58c1cd074a01dd1b6357db2dfda5922bd9ef2f94b4a6b2e20caaae54',
  'shared-5IS55K3R.mjs': '7ac99d630f5c65939dea9299af62d4c3bac61d185fac74dd9480c12ea9ddaf47',
  'shared-HS2QEPQ7.mjs': '23b01d98c40aeb574e6f1142fa325daf2076297d254a180b74d2f48448d26c95',
  'shared-BSGAHRDT.mjs': 'df55787d9db5cdfb80dc063640614fffafe80e97400b4b317969e639bcdb407c',
  'shared-5TEPE4P2.mjs': '8f48e71c505073b098538eae026549993106e548f02a388c9d08e9e415f23d19',
  'shared-GZSEN7WT.mjs': 'f3a90da8087c80bf9068747078fe18248ac696351f1f6934a1cf92e214ca6ac5',
}
const webAdditions = [
  'resources/app/licenses/DSH-WEB-LICENSE.txt',
  'shared-CCFA6MV6.mjs',
  'shared-JVUXD5MH.mjs',
  'shared-LLM7K4GC.mjs',
  'shared-NITEP5WI.mjs',
  'shared-QAKUMVGC.mjs',
  'shared-ZSA3IIXA.mjs',
]
// Gateway bundles renamed by this build. Every 0.2.0 source below carries the
// earlier names, so an upgrade retires those checked copies and adds these.
const renamedBundles = [
  'shared-ZYYVCQB4.mjs',
  'shared-ONPGQR3F.mjs',
  'shared-UES33JP6.mjs',
  'shared-WBKNWYYK.mjs',
]
const replacedBundles = ['shared-4W4CRSNW.mjs', 'shared-7MDOCIKR.mjs', 'shared-KN4S2XFC.mjs']
const addedBundles = [...webAdditions, ...renamedBundles, 'shared-JQ5FEV2N.mjs']
const addedRouter = ['access-dialog.cjs', 'access-dialog.html', 'access-preload.cjs', 'workspace-router.cjs']
const retiredByWeb = [
  'shared-BW33JB4G.mjs',
  'shared-BGDZPUXW.mjs',
  'shared-EPE4EQOA.mjs',
  'shared-TAS3XOIW.mjs',
]
const sharedRetired = [...retiredByWeb, 'shared-IP6B6MWQ.mjs', 'shared-LACX25Q5.mjs', 'shared-UKZBWDVI.mjs']
const published = [
  {
    layout: 'da8c5a075f593347b9238735d63d172664129c2e8563608797c1bcec517d0417',
    payload: 'f0b09e6db91a88323968fd93f40176783d0cb282311ecdc5d256f92a0eef258f',
    retired: [...sharedRetired, 'shared-QTCIZYZL.mjs', 'shared-YHDJGDBY.mjs'],
    added: [...addedBundles, ...addedRouter],
  },
  {
    layout: 'a466674355213f23b393a0dd63f4fe93be42637cdc577aaf131613e8a6a28d49',
    payload: '9c50d47b7736f2797c3d6679f4202aa0169a284a458ffbaf32f526d8a2f31212',
    retired: [...sharedRetired, 'shared-NNKKNOKH.mjs', 'shared-YHDJGDBY.mjs'],
    added: [...addedBundles, ...addedRouter],
  },
  {
    layout: 'a52bdbdbeb07731bb9556ecc428aec60621a1d555758d8ea28b51bbc76e5d3b9',
    payload: '7eee87a9f34a26ec9d2d50e5d0207c1226fd5ad8b9d54f7d87b3799f634ced08',
    retired: [...sharedRetired, 'shared-GJJ3GSE4.mjs', 'shared-XDTILVK4.mjs'],
    added: addedBundles,
  },
  {
    layout: '883bd6efe09e9e564f07f5fee51d7840dc12f96f1e4b40dede396992fbb84ca3',
    payload: '44b1a40991f8cca5502830541b46f6a06c5a089b276e99ab5fba0a18211adfc0',
    retired: [...retiredByWeb, 'shared-WZ5AJLZV.mjs', ...replacedBundles],
    added: [...webAdditions, ...renamedBundles],
  },
  {
    // The published v0.2.0 (source 5625241b) shares the official file list;
    // this build renames the gateway bundles, so upgrades retire the old names
    // and add the new ones.
    layout: '628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a',
    payload: '996da5856e54ff7b9849101273fa5b2a0ad8e3f9d5aa308158af15bff81a5288',
    retired: [...replacedBundles, 'shared-AHTACFRF.mjs'],
    added: renamedBundles,
  },
  {
    // The 0.2.0 update built from the fix/ui-display-glitch branch (source
    // 93f1261b) shares this layout and was installed by its owner; admit it so
    // later builds update it in place.
    layout: '628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a',
    payload: 'aca768ebb4beac5eb513f282f8e76ff32e097cb2b7717be8425288761a121c4c',
    retired: [...replacedBundles, 'shared-AHTACFRF.mjs'],
    added: renamedBundles,
  },
  {
    // The next 0.2.0 update from the same branch (source 09b8d1ca) shares this
    // layout too; admit it so an installation of that build can upgrade.
    layout: '628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a',
    payload: '6948bc524147d9ab7710f422a3141bdf8e76bfeb427e1d05c58b98b64aed014c',
    retired: [...replacedBundles, 'shared-AHTACFRF.mjs'],
    added: renamedBundles,
  },
  {
    // The 0.2.0 update built from feat/codex-tool-output (source 52d46263) is
    // installed by its owner; this build renames its worker chunk, so an
    // upgrade retires the old name and adds the new one.
    layout: '598e65373d940f363f9ad1af9299a4f797249f489673bc5a3fcfd202fada2789',
    payload: 'e855ccb85d89f80fe4b438aba79fe54faa2228feb98acd8fb04c48f4670d7b2d',
    retired: ['shared-5IS55K3R.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    // The 0.2.0 update installed from the c022e7dd portable is replaced by
    // this build's renamed worker chunk; retire its checked copy and add the new one.
    layout: '551ae28f1c07f61b20ebe80e4f9d358b2c7c05ce6943819b4c41a382ddc7a4d5',
    payload: 'ed95212a88212b88a63d6391fe7016ed4f524b0afb1d9f815f0d7d663c195554',
    retired: ['shared-HS2QEPQ7.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    // The 0.2.0 update installed from the 09eaef2f portable is replaced by
    // this build's renamed worker chunk; retire its checked copy and add the new one.
    layout: '00e99c9c19ec45b7614d1f01350ea130364f9820c27daddae97f256b03d00e93',
    payload: '8900e3342b2989ce71c768587fd89e00c6c0485b4e2b69381ba2f293e744246a',
    retired: ['shared-BSGAHRDT.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    // The 0.2.0 update installed from the a2010bb6 portable is replaced by
    // this build's renamed worker chunk; retire its checked copy and add the new one.
    layout: 'd04abaf4b2381c96595ad30ab0667cd81b31241bfacf5ca34522afe154f63522',
    payload: '37b43913ef241c7181e5f329f822fe2aa68842f844b5c5531b3d677e752b7752',
    retired: ['shared-5TEPE4P2.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    // The 0.2.0 updates installed from the c3b3de56 and 614c0cbb portables carry
    // the earlier worker chunk name; retire it and add this build's chunk.
    layout: '4399b8f8913fa12976266b1e57d3bc447b441ddea4dc0fd7c9465f0c4b863d6a',
    payload: '73d8eeb91ab269c87b9eb7bb52a275d22e1d06f4ad0cf46e22288dc05ed22a50',
    retired: ['shared-GZSEN7WT.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    layout: '4399b8f8913fa12976266b1e57d3bc447b441ddea4dc0fd7c9465f0c4b863d6a',
    payload: '6c2ec2e311d3bf1db1b4d237e45f8295d36872967d4c9d358172d7a2024d1dfb',
    retired: ['shared-GZSEN7WT.mjs'],
    added: ['shared-ZYYVCQB4.mjs'],
  },
  {
    // The 0.2.0 update built from b83183da shares this build's file layout;
    // only its payload changed, so admit its payload ID in place.
    layout: '013672a41737de1d38f1be279a654f51f37767c72bc906b37fcf8a3f68479d1c',
    payload: '13735ec8f50ccfcf3ee3d2c9a2e7ab5c9d3fa1b8fc8afc2ed91f21fb68bee0e5',
    retired: [],
    added: [],
  },
]

export function sameVersionUpdate(app) {
  if (app.source.version !== '0.2.0') return
  const src = (name) => (name.includes('/') ? name : 'resources/app/src/' + name)
  const upgrades = []
  for (const old of published) {
    const added = old.added.map(src)
    const retired = old.retired.map(src)
    if (!added.every((p) => app.payload.includes(p)) || retired.some((p) => app.payload.includes(p))) return
    const prior = [...app.payload.filter((p) => !added.includes(p)), ...retired].sort()
    if (sha(JSON.stringify(prior)) !== old.layout) return
    upgrades.push({ ...old, version: '0.2.0', added, retired })
  }
  return upgrades
}

// Every published release supported for in-place upgrade has its complete raw
// portable receipt pinned here. The installer derives every path that must be
// validated, overwritten or retired from these immutable receipts, never from
// files discovered inside the installation folder. Add a new pin for every
// official or prerelease publication; never edit or remove an old pin.
export const officialV020 = Object.freeze({
  version: '0.2.0',
  sourceCommit: 'a6101b8074ef345172c6dc4f3c893859db0e06ec',
  layout: '628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a',
  payload: '996da5856e54ff7b9849101273fa5b2a0ad8e3f9d5aa308158af15bff81a5288',
  receiptSha256: 'b3cab3a9f103a5d9dffdd2a780b298d8a7b751d46a17b38ad1379901ac4246fe',
  payloadFiles: 3087,
  receiptFile: 'official-v0.2.0-receipt.json',
})

export const neoRc1Baseline = Object.freeze({
  version: '0.2.1-neo-rc.1',
  sourceCommit: '653ae8d85129ac0fcf8882bac759133617432ce8',
  layout: '6f9101c4bf11b8630e15790370fec7c3024aff13ac3c147828f075746cf4c984',
  payload: 'b4a8a5ab94c1264bb8581b291dd5a5d6e969225edbaef0f297f50563700eec9e',
  receiptSha256: 'f7c3775b6d08b39e04e64d0ce0cfb9f08010c5b5629cae3c62e6680c9dd48426',
  payloadFiles: 936,
  receiptFile: 'baselines/v0.2.1-neo-rc.1-receipt.json',
})

export const neoRc2Baseline = Object.freeze({
  version: '0.2.1-neo-rc.2',
  sourceCommit: 'ab26ddbbcb50ff2244646ecc468e9b4bf2de92f4',
  layout: '8ab3d3816d693212067fef3bd8d2034a5a4005456485ee73f284c921a5d36a5c',
  payload: '396c2678cd94108b4317cae5627a5e3e9b37fc1106241d063fbfe00515cce356',
  receiptSha256: '32ab25454143932b625ad00553be10b5e04db56f4204aabc9ebb35c02800ea23',
  payloadFiles: 940,
  receiptFile: 'baselines/v0.2.1-neo-rc.2-receipt.json',
})

// Chronological order of all supported previous releases. Every future
// official or prerelease publication must append its clean final receipt.
export const upgradeBaselines = Object.freeze([
  officialV020,
  neoRc1Baseline,
  neoRc2Baseline,
])

function baselineLabel(spec) {
  return spec.version === officialV020.version ? 'official v0.2.0' : spec.version
}

export async function loadPortableBaselineReceipt(spec, root = path.join(desktop, 'installer')) {
  assert(spec && typeof spec === 'object', 'Expected a pinned upgrade baseline receipt')
  assert.equal(typeof spec.receiptFile, 'string', 'Expected a pinned receipt file name')
  const raw = await readFile(path.join(root, spec.receiptFile))
  assert.equal(sha(raw), spec.receiptSha256, 'Pinned ' + baselineLabel(spec) + ' receipt changed')
  let receipt
  try {
    receipt = JSON.parse(raw)
  } catch {
    assert.fail('Pinned ' + baselineLabel(spec) + ' receipt is not valid JSON')
  }
  assert.equal(receipt.format, 1)
  assert.equal(receipt.version, spec.version)
  assert.equal(receipt.source?.version, spec.version)
  assert.equal(receipt.source?.commit, spec.sourceCommit)
  assert.equal(receipt.source?.dirty, false)
  assert.equal(receipt.payloadSha256, spec.payload)
  assert(Array.isArray(receipt.files))
  assert.equal(receipt.payloadSha256, sha(JSON.stringify(receipt.files)))
  assert.equal(receipt.files.length, spec.payloadFiles)
  const files = new Map()
  let bytes = 0
  for (const item of receipt.files) {
    validateName(item.path)
    const key = item.path.toLowerCase()
    assert(!files.has(key) && key !== receiptName, 'Duplicate ' + baselineLabel(spec) + ' receipt path')
    assert(Number.isSafeInteger(item.bytes) && item.bytes >= 0)
    assert.match(item.sha256, /^[a-f0-9]{64}$/)
    files.set(key, item)
    bytes += item.bytes
  }
  assert.equal(bytes, receipt.bytes)
  const payload = [...files.values()].map((item) => item.path).concat(receiptName).sort()
  assert.equal(sha(JSON.stringify(payload)), spec.layout)
  return { ...spec, receipt, files, payloadPaths: payload }
}

/** Backwards-compatible loader for the official v0.2.0 receipt pin. */
export async function loadOfficialPortableReceipt(spec = officialV020, root) {
  return loadPortableBaselineReceipt(spec, root)
}

/**
 * Plan an in-place upgrade from one pinned previous release to a strictly newer
 * candidate. Every path, retired digest and old directory comes from the pinned
 * receipt; the installed files are never used to build a whitelist.
 */
export function baselineUpgrade(app, previous, candidateVersion, baseline) {
  if (compareReleaseVersions(candidateVersion, baseline.version) <= 0) return
  const label = baselineLabel(baseline)
  assert.equal(
    previous.version,
    baseline.version,
    'Only the ' + label + ' installation can upgrade in place; uninstall or migrate other builds separately',
  )
  assert.equal(previous.layout, baseline.layout)
  assert.equal(previous.payload, baseline.payload)
  if (previous.receiptSha256 !== undefined)
    assert.equal(previous.receiptSha256, baseline.receiptSha256, 'Upgrade source receipt mismatch')
  // The fourth argument may be a pinned spec or its loaded receipt. Derive
  // paths and digest metadata only from that pinned receipt, never from the
  // installed directory or a caller-supplied inventory.
  const pinned = baseline.files && baseline.payloadPaths ? baseline : previous
  assert(pinned.files instanceof Map && Array.isArray(pinned.payloadPaths), 'Expected a loaded pinned receipt')
  assert.equal(pinned.version, baseline.version)
  assert.equal(pinned.layout, baseline.layout)
  assert.equal(pinned.payload, baseline.payload)
  assert.equal(pinned.receiptSha256, baseline.receiptSha256)
  const current = new Set(app.payload.map((name) => name.toLowerCase()))
  assert.equal(current.size, app.payload.length, 'Duplicate current payload path')
  const oldPaths = new Map(pinned.payloadPaths.map((name) => [name.toLowerCase(), name]))
  const added = app.payload.filter((name) => !oldPaths.has(name.toLowerCase())).sort()
  const addedKeys = new Set(added.map((name) => name.toLowerCase()))
  const retired = pinned.payloadPaths.filter((name) => !current.has(name.toLowerCase())).sort()
  const rebuilt = [...app.payload.filter((name) => !addedKeys.has(name.toLowerCase())), ...retired].sort()
  assert.equal(sha(JSON.stringify(rebuilt)), pinned.layout, 'Upgrade source layout mismatch')
  assert.notEqual(app.payloadId, pinned.payload, 'Candidate payload is unchanged from ' + baseline.version)
  const hashes = new Map()
  for (const name of retired) {
    const file = pinned.files.get(name.toLowerCase())
    assert(file, 'Retired file is not in the pinned receipt: ' + name)
    assert(file.bytes <= installerHashLimitBytes, 'Review the installer hash limit for retired file ' + name)
    hashes.set(name, file.sha256)
  }
  const changed = []
  for (const name of app.payload) {
    if (name === receiptName) continue
    const old = pinned.files.get(name.toLowerCase())
    if (!old) continue
    const next = app.files?.get(name)
    if (next && next.sha256 !== old.sha256) changed.push(name)
  }
  changed.sort()
  const parentDirectories = (files) => {
    const directories = new Set()
    for (const file of files) {
      const parts = file.split('/')
      for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'))
    }
    return directories
  }
  const currentDirectories = new Set(app.directories)
  const removedDirectories = [...parentDirectories(pinned.payloadPaths)]
    .filter((directory) => !currentDirectories.has(directory))
    .sort(
      (a, b) =>
        b.split('/').length - a.split('/').length || (a < b ? -1 : a > b ? 1 : 0),
    )
  return [
    {
      version: baseline.version,
      layout: baseline.layout,
      payload: baseline.payload,
      retired,
      added,
      changed,
      removedDirectories,
      hashes,
      strictRetired: true,
    },
  ]
}

/** Backwards-compatible official v0.2.0 upgrade plan. */
export function officialUpgrade(app, previous, candidateVersion) {
  if (compareReleaseVersions(candidateVersion, officialV020.version) <= 0) return
  assert.equal(
    previous.version,
    officialV020.version,
    'Only the official v0.2.0 installation can upgrade in place; uninstall or migrate other builds separately',
  )
  assert.equal(previous.layout, officialV020.layout)
  assert.equal(previous.payload, officialV020.payload)
  if (previous.receiptSha256 !== undefined)
    assert.equal(previous.receiptSha256, officialV020.receiptSha256, 'Upgrade source receipt mismatch')
  return baselineUpgrade(app, previous, candidateVersion, previous)
}

export async function updatePlan(app, version) {
  const updates = []
  if (app.source.version === '0.2.0') {
    const same = sameVersionUpdate(app)
    if (same?.length) updates.push(...same)
  }
  for (const baseline of upgradeBaselines) {
    const previous = await loadPortableBaselineReceipt(baseline)
    const upgrade = baselineUpgrade(app, previous, version, previous)
    if (upgrade) updates.push(...upgrade)
  }
  return updates.length ? updates : undefined
}

export function includeLists(app, update) {
  const appVersion = app.version ?? app.source.version
  const runtime = (name) =>
    name
      .split('/')
      .join('\\')
      .replaceAll('$', () => '$$')
  const checks = (prefix) =>
    [
      ...app.directories.map((d) => 'Push "$INSTDIR\\' + runtime(d) + '"\nCall ' + prefix + 'CheckDirectory'),
      ...app.payload.map((p) => 'Push "$INSTDIR\\' + runtime(p) + '"\nCall ' + prefix + 'CheckFile'),
    ].join('\n')
  // The receipt already covers the complete input tree. Never use wildcards.
  // Each profile has its own list of new paths. For example the last
  // release already owned the access dialog and the workspace router.
  const additions = []
  const retire = (action) =>
    [
      ...update.flatMap(({ layout, payload, retired, hashes, strictRetired }, index) => [
        (index ? '${ElseIf}' : '${If}') + ' $FromLayout == "' + layout + '"',
        '${AndIf} $FromPayload == "' + payload + '"',
        ...retired.map((file) => {
          const hash = hashes?.get(file) ?? retiredHashes[path.posix.basename(file)]
          assert.match(hash, /^[a-f0-9]{64}$/)
          const mode = strictRetired ? (action === 'inspect' ? 'verify' : 'remove') : action
          return '!insertmacro CheckBundle "$INSTDIR\\' + runtime(file) + '" "' + hash + '" "' + mode + '"'
        }),
      ]),
      '${Else}',
      '!insertmacro Fail OwnerError 3',
      '${EndIf}',
    ].join('\n')
  const install = []
  let output
  for (const file of app.payload) {
    const dir = path.posix.dirname(file)
    if (output !== dir) {
      output = dir
      install.push(
        'SetOutPath "$INSTDIR' + (dir === '.' ? '' : '\\' + runtime(dir)) + '"',
        '!insertmacro CheckError',
      )
    }
    const leaf = runtime(path.posix.basename(file))
    const source = path.join(app.base, file)
    const upgrades = update?.filter((old) => old.added.includes(file))
    if (upgrades?.length) {
      const { bytes, sha256 } = app.files.get(file)
      assert(bytes <= installerHashLimitBytes, 'Review the installer hash limit for ' + file)
      for (const { layout, payload } of upgrades) {
        additions.push(
          '${If} $FromLayout == "' + layout + '"',
          '${AndIf} $FromPayload == "' + payload + '"',
          '!insertmacro CheckAddition "' + runtime(file) + '" "' + leaf + '" "' + source + '" "' + sha256 + '"',
          '${EndIf}',
        )
      }
      // Multiple pinned releases (including same-layout releases with
      // different payloads) may each own this addition. Match both origin
      // fields with an ElseIf chain instead of combining AndIf and OrIf.
      install.push(
        ...upgrades.map(
          ({ layout, payload }, i) =>
            (i ? '${ElseIf}' : '${If}') +
            ' $FromLayout == "' +
            layout +
            '"\n${AndIf} $FromPayload == "' +
            payload +
            '"\n!insertmacro InstallAddition "' +
            leaf +
            '" "' +
            sha256 +
            '"',
        ),
        '${Else}',
      )
    }
    install.push('File "/oname=' + leaf + '" "' + source + '"', '!insertmacro CheckError')
    if (upgrades?.length) install.push('${EndIf}')
  }
  const remove = app.payload.map((p) => 'Delete "$INSTDIR\\' + runtime(p) + '"\n!insertmacro CheckError')
  const folders = app.directories.toReversed().map((p) => 'RMDir "$INSTDIR\\' + runtime(p) + '"')
  // Published builds that share this layout change only their payload. Their
  // payload IDs admit an in-place upgrade in the same-layout ownership branch;
  // any other payload for this layout stays refused.
  const sameLayout = update?.filter((old) => old.layout === app.layout) ?? []
  const priorVersions = [...new Set((update ?? []).map((old) => old.version ?? appVersion))]
  const removedDirectories = (update ?? []).some((old) => old.removedDirectories?.length)
  const retireDirectories = [
    ...(update ?? []).flatMap(({ layout, payload, removedDirectories = [] }, index) => [
      (index ? '${ElseIf}' : '${If}') + ' $FromLayout == "' + layout + '"',
      '${AndIf} $FromPayload == "' + payload + '"',
      ...removedDirectories.map((directory) => 'RMDir "$INSTDIR\\' + runtime(directory) + '"'),
    ]),
    '${Else}',
    '!insertmacro Fail OwnerError 3',
    '${EndIf}',
  ].join('\n')
  return {
    ...(update && {
      CHECK_RETIRED: retire('inspect'),
      DELETE_RETIRED: retire('retire'),
      CHECK_ADDITIONS: additions.join('\n'),
      ...(removedDirectories && { DELETE_RETIRED_DIRECTORIES: retireDirectories }),
      CHECK_PRIOR: [
        ...priorVersions.map((prior, index) => (index ? '${OrIf}' : '${If}') + ' $5 == "' + prior + '"'),
        '${Else}',
        '!insertmacro Fail OwnerError 3',
        '${EndIf}',
      ].join('\n'),
      ...(sameLayout.length && {
        CHECK_SAME_LAYOUT: [
          ...sameLayout.flatMap((old, index) => [
            (index ? '${ElseIf}' : '${If}') + ' $4 == "' + old.payload + '"',
            '${AndIf} $5 == "' + (old.version ?? appVersion) + '"',
          ]),
          '${Else}',
          '!insertmacro Fail OwnerError 3',
          '${EndIf}',
        ].join('\n'),
      }),
    }),
    CHECK_INSTALL: checks(''),
    CHECK_UNINSTALL: checks('un.'),
    INSTALL_FILES: install.join('\n'),
    DELETE_FILES: remove.join('\n'),
    DELETE_DIRECTORIES: folders.join('\n'),
  }
}

export async function buildInstaller({ appDir, outDir, nsis, testRoot }) {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 is required')
  const { version } = await json(path.join(desktop, 'package.json'))
  const release = parseReleaseVersion(version)
  const make = await compiler(nsis)
  const app = await inspectApplication(safePath(appDir), version)
  safePath(app.base)
  const out = safePath(outDir)
  assert(
    !path
      .resolve(out)
      .toLowerCase()
      .startsWith(app.base.toLowerCase() + '\\') && out.toLowerCase() !== app.base.toLowerCase(),
    'Output must be outside the application',
  )
  await mkdir(out, { recursive: true })
  assert.equal(path.relative(await realpath(out), out), '', 'Use a physical output directory')
  const testing = testRoot !== undefined
  const file = (testing ? 'I-Harness-Test-Setup-' : 'I-Harness-Setup-') + version + '.exe'
  const output = path.join(out, file)
  assert(
    !(await lstat(output).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })),
    'Refusing to overwrite an installer',
  )
  const maxRoot = Math.min(
    ...app.payload.map((p) => 258 - p.length),
    ...app.directories.map((p) => 247 - p.length),
  )
  const update = await updatePlan(app, version)
  const defs = {
    APP_VERSION: version,
    APP_VERSION_CORE: release.core,
    APP_VERSION_QUAD: release.quad,
    PAYLOAD_ID: app.payloadId,
    LAYOUT_ID: app.layout,
    SIZE_KIB: Math.ceil(app.total / 1024),
    MAX_ROOT: maxRoot,
    HASH_LIMIT: installerHashLimitBytes,
    HASH_LIMIT_PLUS_ONE: installerHashLimitBytes + 1,
  }
  if (testing) {
    assert.equal(path.relative(out, safePath(testRoot)), '', 'Test output and root must coincide')
    assert.equal((await readdir(out)).length, 0, 'An isolated installer needs an empty test directory')
    assert(path.join(out, 'I-Harness').length <= maxRoot, 'Test root is too long')
    defs.TEST_TOKEN = randomBytes(16).toString('hex')
    defs.TEST_ROOT = out
    await writeFile(
      path.join(out, '.ih-setup-test-owner.ini'),
      '[Test]\r\nToken=' + defs.TEST_TOKEN + '\r\n',
      { flag: 'wx' },
    )
  }
  const stage = await mkdtempDisposable(path.join(out, '.nsis-'))
  const identity = await lstat(stage.path, { bigint: true })
  try {
    for (const [key, body] of Object.entries(includeLists(app, update))) {
      defs[key] = path.join(stage.path, key + '.nsh')
      await writeFile(defs[key], body + '\n', { flag: 'wx' })
    }
    const artifact = path.join(stage.path, file)
    defs.OUTPUT_EXE = artifact
    const args = [
      '/NOCONFIG',
      '/WX',
      '/V2',
      '/INPUTCHARSET',
      'UTF8',
      ...Object.entries(defs).map(([k, v]) => '/D' + k + '=' + v),
      path.join(desktop, 'installer/desktop.nsi'),
    ]
    await run(make.exe, args, { windowsHide: true, maxBuffer: 2000000 })
    const sha256 = await sha256File(artifact)
    await copyFile(artifact, output, constants.COPYFILE_EXCL)
    assert.equal(await sha256File(output), sha256)
    return {
      output,
      version,
      numericVersion: release.core,
      windowsVersion: release.quad,
      sha256,
      source: app.source,
      files: app.payload.length,
      payloadSha256: app.payloadId,
      receiptSha256: app.receiptSha256,
      maxRoot,
      compiler: make.version,
      testOnly: testing,
      ...(testing && { testRoot: out }),
    }
  } finally {
    const now = await lstat(stage.path, { bigint: true })
    assert(
      now.isDirectory() &&
        !now.isSymbolicLink() &&
        identity.ino === now.ino &&
        identity.dev === now.dev &&
        path.relative(out, path.dirname(await realpath(stage.path))) === '',
      'Temporary directory changed',
    )
    await stage.remove()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = { type: 'string' }
  const { values } = parseArgs({
    options: { 'app-dir': value, 'out-dir': value, nsis: value, 'test-root': value },
  })
  assert(values['app-dir'] && values['out-dir'], 'Supply --app-dir PORTABLE and --out-dir OUTPUT')
  try {
    console.log(
      JSON.stringify(
        await buildInstaller({
          appDir: values['app-dir'],
          outDir: values['out-dir'],
          nsis: values.nsis,
          testRoot: values['test-root'],
        }),
      ),
    )
  } catch (e) {
    console.error(e.stderr?.trim() || e.stdout?.trim() || e.message)
    process.exitCode = 1
  }
}
