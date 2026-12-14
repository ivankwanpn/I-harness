import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createRuntimeInspector, assessRuntime } from '@ih-neo/workspace-runtime'

function elf(machine = 62, little = true) {
  const body = Buffer.alloc(64)
  body.set([0x7f, 0x45, 0x4c, 0x46, 2, little ? 1 : 2, 1])
  const write = little ? 'writeUInt16LE' : 'writeUInt16BE'
  body[write](3, 16)
  body[write](machine, 18)
  return body
}
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-inspect-'))
  onTestFinished(async () => {
    if (path.dirname(root) !== path.resolve(tmpdir())) throw Error('unexpected fixture path')
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  const workspace = path.join(root, 'work')
  await mkdir(workspace)
  const file = path.join(root, 'node')
  const signal = new AbortController().signal
  return { workspace, file, signal, ...createRuntimeInspector(workspace) }
}
it('pins bytes outside the project without needing executable permissions or spawning anything', async () => {
  const { inspect, file, signal } = await setup()
  await writeFile(file, elf(), { mode: 0o600 })
  const original = await inspect(file, signal)
  expect(original).toEqual({
    file: await realpath(file),
    sha256: createHash('sha256')
      .update(await readFile(file))
      .digest('hex'),
    platform: 'linux',
    arch: 'x64',
    machine: 62,
  })
  expect(Object.isFrozen(original)).toBe(true)
  expect(await inspect(file, signal, original.sha256)).toBe(original)
  await expect(inspect(file, signal, '0'.repeat(64))).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_CHANGED',
  })
  await writeFile(file, elf(183))
  await utimes(file, 1, 1)
  await expect(inspect(file, signal, original.sha256)).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_CHANGED',
  })
  expect((await inspect(file, signal)).arch).toBe('arm64')
})
it('recognizes big endian ELF and leaves other architectures unknown', async () => {
  const { inspect, file, signal } = await setup()
  await writeFile(file, elf(22, false))
  expect(await inspect(file, signal)).toMatchObject({ arch: 's390x', machine: 22 })
  await writeFile(file, elf(0xface))
  await utimes(file, 1, 1)
  expect(await inspect(file, signal)).toMatchObject({ arch: null, machine: 0xface })
})
it('refuses project files, missing files, invalid ELF and cancelled reads without disclosing paths', async () => {
  const { workspace, file, inspect, signal } = await setup()
  const project = path.join(workspace, 'node')
  await writeFile(project, elf())
  await expect(inspect(project, signal)).rejects.toMatchObject({ code: 'VERIFY_RUNTIME_IN_WORKSPACE' })
  await expect(inspect('node', signal)).rejects.toMatchObject({ code: 'VERIFY_RUNTIME_REQUIRED' })
  await expect(inspect(file, signal)).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_UNAVAILABLE',
    message: expect.not.stringContaining(file),
  })
  for (const bytes of [Buffer.from('ELF'), elf().fill(0, 4, 7), elf().fill(0, 16, 18)]) {
    await writeFile(file, bytes)
    await expect(inspect(file, signal)).rejects.toMatchObject({ code: 'VERIFY_RUNTIME_FORMAT' })
  }
  await expect(inspect(file, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})
const target = { platform: 'linux', arch: 'x64', machine: 62 }
const evidence = (...requirements) => ({ schema: 1, unresolved: 0, requirements })
it('only incompatible declared values or native formats can rule out a run', () => {
  expect(assessRuntime(evidence({ name: '@s/p', os: ['win32', 'linux'], cpu: ['!arm64'] }), target)).toEqual({
    state: 'no-known-conflict',
    conflicts: [],
  })
  for (const [field, item] of [
    ['os', { os: ['!linux'] }],
    ['cpu', { cpu: ['arm', 'arm64'] }],
    ['binary', { native: { format: 'elf', machine: 183 } }],
    ['binary', { native: { format: 'pe' } }],
    ['binary', { native: { format: 'mach-o' } }],
  ]) {
    expect(assessRuntime(evidence({ name: 'addon', ...item }), target)).toEqual({
      state: 'incompatible',
      conflicts: [{ name: 'addon', field }],
    })
  }
})
it('does not infer compatibility from absent or ambiguous evidence or a matching native architecture', () => {
  for (const input of [
    undefined,
    { schema: 1 },
    { ...evidence(), unresolved: 1 },
    evidence({ name: '../unsafe', os: ['!linux'] }),
    evidence({ name: 'addon', cpu: ['arm', 'future'] }),
    evidence({ name: 'addon', native: { format: 'elf', machine: 62 } }),
  ]) {
    expect(assessRuntime(input, target)).toEqual({ state: 'unverified', conflicts: [] })
  }
  expect(assessRuntime(evidence({ name: 'p', cpu: ['arm'] }), { platform: 'linux' }).state).toBe('unverified')
})
it('keeps libc unresolved until an actual probe and detects mutually exclusive requirements', () => {
  const a = { name: 'a', libc: ['glibc'] },
    b = { name: 'b', libc: ['!glibc'] }
  expect(assessRuntime(evidence(a), target)).toEqual({
    state: 'unverified',
    conflicts: [],
    allowedLibc: ['glibc'],
  })
  expect(assessRuntime(evidence(a), { ...target, libc: 'glibc' }).state).toBe('no-known-conflict')
  expect(assessRuntime(evidence(a), { ...target, libc: 'musl' }).conflicts).toEqual([
    { name: 'a', field: 'libc' },
  ])
  expect(assessRuntime(evidence(a, b), target).state).toBe('incompatible')
})
