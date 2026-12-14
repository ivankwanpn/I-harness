import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { importTestDependencies } from '@ih-neo/test-artifacts'

const inVitest = process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
const { test } = inVitest ? await import('vitest') : await import('node:test')

function scenario(title, run) {
  test(title, async () => {
    const base = process.env.TEST_ARTIFACTS_TMPDIR ?? tmpdir()
    const directory = await mkdtemp(path.join(base, 'test-artifacts-'))
    try {
      await run(await fixture(directory))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

async function fixture(directory) {
  const installRoot = path.join(directory, 'prepared')
  const inputs = []
  async function put(name, value) {
    const file = path.join(installRoot, name)
    await mkdir(path.dirname(file), { recursive: true })
    const data = Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)
    await writeFile(file, data)
    return Buffer.from(data)
  }
  async function proof(name, value) {
    const data = await put(name, value)
    const oid = createHash('sha256')
      .update('blob ' + data.length + '\0')
      .update(data)
      .digest('hex')
    inputs.push({ path: name, oid })
  }
  async function link(name, target) {
    const file = path.join(installRoot, name)
    await mkdir(path.dirname(file), { recursive: true })
    const absolute = path.join(installRoot, target)
    if (process.platform === 'win32') await symlink(absolute, file, 'junction')
    else await symlink(path.relative(path.dirname(file), absolute), file, 'dir')
  }
  async function runner(dir, fields = {}) {
    await put(dir + '/package.json', { name: 'vitest', version: '3.2.7', bin: './vitest.mjs', ...fields })
    await put(dir + '/vitest.mjs', 'throw Error("runner must never execute")')
  }
  await proof('package-lock.json', '{}')
  await runner('node_modules/vitest')
  return {
    put,
    proof,
    link,
    runner,
    run: (options) => importTestDependencies({ installRoot, directory, inputs, packageDir: '.', ...options }),
  }
}

// The default is an inert PE32+ DLL with a complete optional header and no sections.
function pe(wide = true) {
  const bytes = Buffer.alloc(512)
  bytes.write('MZ')
  bytes.writeUInt32LE(128, 0x3c)
  bytes.write('PE\0\0', 128)
  bytes.writeUInt16LE(wide ? 0x8664 : 0x14c, 132)
  bytes.writeUInt16LE(wide ? 240 : 224, 148)
  bytes.writeUInt16LE(wide ? 0x2022 : 0x2102, 150)
  bytes.writeUInt16LE(wide ? 0x20b : 0x10b, 152)
  return bytes
}

function elf(machine, bigEndian = false, wide = true) {
  const bytes = Buffer.alloc(wide ? 64 : 52)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, bigEndian ? 2 : 1, 1])
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  view.setUint16(16, 3, !bigEndian)
  view.setUint16(18, machine, !bigEndian)
  view.setUint32(20, 1, !bigEndian)
  view.setUint16(wide ? 52 : 40, bytes.length, !bigEndian)
  return bytes
}

async function nativeEvidence(f, binaries) {
  const dependencies = Object.fromEntries(Object.keys(binaries).map((name) => [name, '1']))
  await f.proof('package.json', { dependencies })
  for (const [name, bytes] of Object.entries(binaries)) {
    await f.put('node_modules/' + name + '/package.json', { main: './binding.node' })
    await f.put('node_modules/' + name + '/binding.node', bytes)
  }
  return (await f.run({ collectPlatformEvidence: true })).platformEvidence
}

async function expectUnknown(f, binaries) {
  const names = Object.keys(binaries).sort()
  assert.deepEqual(await nativeEvidence(f, binaries), {
    schema: 1,
    requirements: names.map((name) => ({ name, native: { format: 'unknown' } })),
    unresolved: names.length,
  })
}

scenario('a 20-byte version-zero ARM64 ELF prefix supplies no conflicting machine', async (f) => {
  const fragment = Buffer.alloc(20)
  fragment.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 0])
  fragment.writeUInt16LE(3, 16)
  fragment.writeUInt16LE(183, 18)
  assert.deepEqual(await nativeEvidence(f, { addon: fragment }), {
    schema: 1,
    requirements: [{ name: 'addon', native: { format: 'unknown' } }],
    unresolved: 1,
  })
})

scenario('inconsistent ELF fields and truncated tables leave the machine unknown', async (f) => {
  const truncatedTable = elf(183)
  truncatedTable.writeBigUInt64LE(64n, 32)
  truncatedTable.writeUInt16LE(56, 54)
  truncatedTable.writeUInt16LE(1, 56)
  await expectUnknown(f, {
    prefix: elf(183).subarray(0, 20),
    short64: elf(183).subarray(0, 63),
    short32: elf(40, false, false).subarray(0, 51),
    badClass: elf(183).fill(0, 4, 5),
    swapped: elf(183).fill(2, 5, 6),
    identVersion: elf(183).fill(0, 6, 7),
    headerVersion: elf(183).fill(0, 20, 24),
    wrongSize: elf(183).fill(0, 52, 54),
    executable: elf(183).fill(2, 16, 17),
    noMachine: elf(0),
    unrecognized: elf(0xffff),
    wrongWidth: elf(183, false, false),
    wrongOrder: elf(62, true),
    truncatedTable,
  })
})

scenario('incomplete or contradictory PE headers supply no platform evidence', async (f) => {
  await expectUnknown(f, {
    signatureOnly: pe().subarray(0, 132),
    shortOptional: pe().subarray(0, 391),
    noOptional: pe().fill(0, 148, 150),
    noMachine: pe().fill(0, 132, 134),
    missingSections: pe().fill(4, 134, 135),
    noDll: pe().fill(0, 151, 152),
    wrongWidth: pe(false).fill(2, 153, 154),
    invalidMagic: pe().fill(0, 152, 154),
    overflow: pe().fill(0xff, 260, 264),
  })
})

scenario('leaves Mach-O fragments and non-library file types unclassified', async (f) => {
  const mac = Buffer.alloc(32)
  mac.writeUInt32LE(0xfeedfacf)
  const cpu = Buffer.from(mac)
  cpu.writeUInt32LE(0x0100000c, 4)
  const commands = Buffer.from(cpu)
  commands.writeUInt32LE(8, 12)
  commands.writeUInt32LE(1, 16)
  commands.writeUInt32LE(24, 20)
  await expectUnknown(f, {
    magicOnly: mac,
    noCpu: Buffer.from(mac).fill(8, 12, 13),
    noType: cpu,
    executable: Buffer.from(cpu).fill(2, 12, 13),
    truncatedCommands: commands,
    short: commands.subarray(0, 31),
  })
})

scenario('recognizes 32-bit and 64-bit library headers without declared OS restrictions', async (f) => {
  const mac = Buffer.alloc(28 + 24)
  mac.writeUInt32BE(0xfeedface)
  mac.writeUInt32BE(18, 4)
  mac.writeUInt32BE(6, 12)
  mac.writeUInt32BE(1, 16)
  mac.writeUInt32BE(24, 20)
  mac.writeUInt32BE(0x1b, 28) // LC_UUID
  mac.writeUInt32BE(24, 32)
  const x64 = Buffer.alloc(65536 + 56)
  x64.set(elf(62))
  x64.writeBigUInt64LE(65536n, 32)
  x64.writeUInt16LE(56, 54)
  x64.writeUInt16LE(1, 56)
  x64.writeUInt32LE(1, 65536) // PT_LOAD beyond the captured header chunk
  const evidence = await nativeEvidence(f, {
    arm: elf(40, false, false),
    mac,
    win32: pe(false),
    win64: pe(),
    x64,
  })
  assert.deepEqual(evidence, {
    schema: 1,
    requirements: [
      { name: 'arm', native: { format: 'elf', machine: 40 } },
      { name: 'mac', native: { format: 'mach-o' } },
      { name: 'win32', native: { format: 'pe' } },
      { name: 'win64', native: { format: 'pe' } },
      { name: 'x64', native: { format: 'elf', machine: 62 } },
    ],
    unresolved: 0,
  })
})

scenario('reports a required Windows addon without changing runner metadata or tar bytes', async (f) => {
  await f.proof('package.json', { devDependencies: { addon: '1', vitest: '3.2.7' } })
  await f.put('node_modules/addon/package.json', {
    name: 'addon',
    os: ['win32'],
    cpu: ['x64'],
    main: './binding.node',
  })
  await f.put('node_modules/addon/binding.node', pe())
  const original = await f.run()
  assert.ok(!Object.hasOwn(original, 'platformEvidence'))
  const bytes = await readFile(original.file)
  assert.deepEqual(await f.run({ collectPlatformEvidence: false }), original)
  let runner
  const { platformEvidence, ...same } = await f.run({
    collectPlatformEvidence: true,
    acceptRunner(metadata) {
      runner = metadata
    },
  })
  assert.deepEqual(runner, { entry: original.entry, vitestVersion: '3.2.7', packageDir: '.' })
  assert.deepEqual(platformEvidence, {
    schema: 1,
    requirements: [{ name: 'addon', os: ['win32'], cpu: ['x64'], native: { format: 'pe' } }],
    unresolved: 0,
  })
  assert.deepEqual(same, original)
  assert.deepEqual(await readFile(same.file), bytes)
  assert.equal(same.sha256, createHash('sha256').update(bytes).digest('hex'))
})

scenario('uses the selected pnpm links, hoisted dependencies and actual runner only', async (f) => {
  await f.proof('package.json', { dependencies: { unrelated: '1' } })
  await f.proof('apps/ui/package.json', {
    dependencies: { '@scope/linux': '1', hoisted: '1' },
    devDependencies: { '@scope/linux': '1' },
  })
  const addon = 'node_modules/.pnpm/linux@1/node_modules/@scope/linux'
  const runner = 'node_modules/.pnpm/vitest@3/node_modules/vitest'
  await f.put('node_modules/unrelated/package.json', { os: ['win32'] })
  await f.put('node_modules/@scope/linux/package.json', { os: ['win32'] })
  await f.put(addon + '/package.json', { os: ['linux'], cpu: ['arm64'], libc: 'musl', main: 'bin/a.node' })
  await f.put(addon + '/bin/a.node', elf(183))
  await f.put(addon + '/bin/unused.node', pe())
  await f.put('node_modules/hoisted/package.json', { os: ['!win32'], main: './a.node' })
  await f.put('node_modules/hoisted/a.node', elf(21, true))
  await f.runner('node_modules/vitest', { os: ['win32'] })
  await f.runner(runner, { os: ['linux'], main: 'unrelated.node' })
  await f.put(runner + '/unrelated.node', pe())
  await f.link('apps/ui/node_modules/@scope/linux', addon)
  await f.link('apps/ui/node_modules/vitest', runner)
  const artifact = await f.run({ collectPlatformEvidence: true, packageDir: 'apps/ui' })
  assert.equal(artifact.entry, runner + '/vitest.mjs')
  assert.deepEqual(artifact.platformEvidence, {
    schema: 1,
    requirements: [
      {
        name: '@scope/linux',
        os: ['linux'],
        cpu: ['arm64'],
        libc: ['musl'],
        native: { format: 'elf', machine: 183 },
      },
      { name: 'hoisted', os: ['!win32'], native: { format: 'elf', machine: 21 } },
      { name: 'vitest', os: ['linux'] },
    ],
    unresolved: 0,
  })
})

scenario('excludes optional overrides, peers, transitive dependencies and bundled variants', async (f) => {
  await f.proof('package.json', {
    dependencies: { wrapper: '1', overridden: '1' },
    devDependencies: { optionalDev: '1' },
    optionalDependencies: { overridden: '2', optionalDev: '1', optional: '1' },
    peerDependencies: { peer: '1' },
  })
  for (const name of ['optional', 'optionalDev', 'overridden', 'peer', 'transitive']) {
    await f.put('node_modules/' + name + '/package.json', { os: ['win32'], main: './foreign.node' })
    await f.put('node_modules/' + name + '/foreign.node', pe())
  }
  await f.put('node_modules/wrapper/package.json', {
    main: 'index.js',
    dependencies: { transitive: '1' },
    optionalDependencies: { optional: '1' },
  })
  await f.put('node_modules/wrapper/index.js', 'throw Error("private dispatcher text")')
  await f.put('node_modules/wrapper/prebuilds/win32/foreign.node', pe())
  const { platformEvidence } = await f.run({ collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, { schema: 1, requirements: [], unresolved: 0 })
})

scenario('returns empty evidence for an unconstrained runner with no direct dependencies', async (f) => {
  await f.proof('package.json', { name: 'project', os: ['win32'] })
  await f.put('node_modules/unreachable/package.json', { os: ['win32'] })
  const { platformEvidence } = await f.run({ collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, { schema: 1, requirements: [], unresolved: 0 })
})

scenario('does not guess missing or ambiguous entries or expose untrusted metadata', async (f) => {
  await f.proof('package.json', {
    dependencies: { missing: '1', corrupt: '1', conditional: '1', outside: '1', unsafe: '1', large: '1' },
  })
  await f.put('node_modules/corrupt/package.json', Buffer.from([0xff, 0x01]))
  await f.put('node_modules/conditional/package.json', {
    main: './win.node',
    exports: { '.': { win32: './win.node', default: './linux.node' } },
  })
  await f.put('node_modules/conditional/win.node', pe())
  await f.put('node_modules/conditional/linux.node', elf(62))
  await f.put('node_modules/outside/package.json', { main: '../conditional/win.node' })
  await f.put('node_modules/unsafe/package.json', {
    name: '/operator/private',
    os: ['win32', '/operator/private'],
    cpu: ['token=secret'],
    libc: 'arbitrary script text',
    main: '/operator/private/secret.node',
  })
  await f.put('node_modules/large/package.json', { os: ['win32'], extra: 'x'.repeat(1024 * 1024) })
  const { platformEvidence } = await f.run({ collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, { schema: 1, requirements: [], unresolved: 6 })
})

scenario('distinguishes Mach-O from ambiguous magic, truncated PE and invalid ELF data', async (f) => {
  await f.proof('package.json', { dependencies: { mac: '1', stub: '1', invalid: '1', ambiguous: '1' } })
  const mac = Buffer.alloc(32)
  mac.writeUInt32LE(0xfeedfacf)
  mac.writeUInt32LE(0x0100000c, 4)
  mac.writeUInt32LE(8, 12)
  const invalid = elf(62)
  invalid[5] = 0
  const stub = pe()
  stub.writeUInt32LE(0xffffffff, 0x3c)
  const ambiguous = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 1])
  for (const [name, bytes] of Object.entries({ mac, invalid, stub, ambiguous })) {
    await f.put('node_modules/' + name + '/package.json', {
      main: './addon.node',
      os: name === 'stub' ? ['win32'] : undefined,
    })
    await f.put('node_modules/' + name + '/addon.node', bytes)
  }
  const { platformEvidence } = await f.run({ collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, {
    schema: 1,
    requirements: [
      { name: 'ambiguous', native: { format: 'unknown' } },
      { name: 'invalid', native: { format: 'unknown' } },
      { name: 'mac', native: { format: 'mach-o' } },
      { name: 'stub', os: ['win32'], native: { format: 'unknown' } },
    ],
    unresolved: 3,
  })
})

scenario('does not use a sibling installation or read a linked workspace outside the archive', async (f) => {
  await f.proof('package.json', {})
  await f.proof('apps/current/package.json', { dependencies: { sibling: '1', linked: '1' } })
  await f.proof('apps/other/package.json', { name: 'linked', os: ['win32'], main: './addon.node' })
  await f.put('apps/other/addon.node', pe())
  await f.put('apps/other/node_modules/sibling/package.json', { os: ['win32'] })
  await f.link('apps/current/node_modules/linked', 'apps/other')
  const { platformEvidence } = await f.run({ packageDir: 'apps/current', collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, { schema: 1, requirements: [], unresolved: 2 })
})

scenario('unparseable selected metadata stays advisory but a failed proof still rejects', async (f) => {
  await f.proof('package.json', '{')
  const { platformEvidence } = await f.run({ collectPlatformEvidence: true })
  assert.deepEqual(platformEvidence, { schema: 1, requirements: [], unresolved: 1 })
  await f.put('package.json', { dependencies: { substitute: '1' } })
  await assert.rejects(f.run({ collectPlatformEvidence: true }), /OID mismatch: package.json/)
})
