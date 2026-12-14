import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createSandboxPlan,
  sameSandboxPlan,
  sandboxSummary,
  verifySandboxReceipt,
  type SandboxContext,
  type SandboxEvidence,
  type SandboxReceipt,
  type SandboxRequest,
} from '../src/index.ts'

const context: SandboxContext = {
  scope: 'fixture-scope',
  sessionId: 'session-1',
  birth: 'b'.repeat(64),
  target: { platform: 'wsl2', distribution: 'Ubuntu-24.04' },
  runtimeSha256: 'a'.repeat(64),
  revision: 'c'.repeat(40),
}
const request = { command: "  printf '本機🔒'  \r\n", interactive: false }
const plan = createSandboxPlan(context, request)
const hash = (s: string) => createHash('sha256').update(s).digest('hex')

describe('local sh approval', () => {
  it('keeps the exact text locally and returns a detached, frozen selection and summary', () => {
    const target = { platform: 'wsl2' as const, distribution: 'Ubuntu-24.04' }
    const input = { ...request }
    const selected = createSandboxPlan({ ...context, target }, input)
    target.distribution = 'Debian'
    input.command = 'different'
    const summary = sandboxSummary(selected)
    expect(selected.command).toBe(request.command)
    expect(summary.target).toEqual(context.target)
    expect(summary.commandSha256).toBe(hash(request.command))
    expect(summary).not.toHaveProperty('command')
    expect(JSON.stringify(summary)).not.toContain('本機')
    for (const part of [selected, selected.limits, selected.target, summary, summary.limits, summary.target])
      expect(Object.isFrozen(part)).toBe(true)
    expect(summary).toMatchObject({ recipe: 'shell:command-v1', cwd: '/workspace', timeoutMs: null })
    expect(summary.limits).toEqual({
      network: 'isolated',
      workspace: 'read-only',
      tmpBytes: 67108864,
      memoryBytes: 805306368,
      swapBytes: 0,
      tasks: 96,
      cpuQuotaPercent: 150,
      streamBytes: 1048576,
      stdin: 'closed',
    })
    const { digest, ...selection } = summary
    expect(digest).toBe(hash(JSON.stringify(selection)))
  })

  it('counts exact UTF-8 bytes and rejects empty, NUL or malformed text without echoing it', () => {
    const boundary = '🔒'.repeat(4096)
    expect(createSandboxPlan(context, { ...request, command: boundary }).command).toBe(boundary)
    for (const command of [
      '',
      ' \t\n',
      boundary + 'x',
      'x'.repeat(16385),
      'secret\0',
      '\ud800',
      '\udfff',
      42,
    ])
      expect(() => createSandboxPlan(context, { ...request, command } as SandboxRequest)).toThrow(
        /^Invalid sh command or stdin mode$/,
      )
  })

  it('requires explicit boolean stdin and only accepts an optional positive safe integer timeout', () => {
    const linux = { ...context, target: { platform: 'linux' as const }, revision: 'd'.repeat(64) }
    const choice = createSandboxPlan(linux, { ...request, interactive: true, timeoutMs: 1 })
    expect(choice).toMatchObject({ target: { platform: 'linux' }, timeoutMs: 1, limits: { stdin: 'pipe' } })
    for (const invalid of [
      { command: 'x' },
      { interactive: false },
      { ...request, interactive: 1 },
      { ...request, interactive: 'false' },
      ...[0, -1, 1.25, Infinity, NaN, 2 ** 53, '1', null, undefined].map((timeoutMs) => ({
        ...request,
        timeoutMs,
      })),
    ])
      expect(() => createSandboxPlan(context, invalid as SandboxRequest)).toThrow(TypeError)
  })

  it('rejects incomplete pins, unsupported targets and extra settings at each boundary', () => {
    for (const override of [
      { scope: '' },
      { sessionId: ' ' },
      { birth: '\0' },
      { runtimeSha256: 'a'.repeat(63) },
      { runtimeSha256: 'G'.repeat(64) },
      { revision: 'main' },
      { revision: 'f'.repeat(39) },
      { revision: 'f'.repeat(41) },
      { revision: 'z'.repeat(64) },
      { workspace: '/host' },
      { target: null },
      { target: { platform: 'win32' } },
      { target: { platform: 'wsl1' } },
      { target: { platform: 'linux', distribution: 'Ubuntu' } },
      ...[undefined, '', '-x', 'a/b', 'a b', 'a'.repeat(65)].map((distribution) => ({
        target: { platform: 'wsl2', distribution },
      })),
    ])
      expect(() => createSandboxPlan({ ...context, ...override } as SandboxContext, request)).toThrow(
        TypeError,
      )
    for (const key of ['shell', 'cwd', 'args', 'env', 'stdin', 'limits', 'revision', 'target', Symbol()])
      expect(() => createSandboxPlan(context, { ...request, [key]: undefined })).toThrow(TypeError)
  })

  it('never invokes getters or proxy traps when validating unknown inputs', () => {
    let reads = 0
    const read = () => {
      reads++
      return 'x'
    }
    for (const invalid of [
      Object.create(request),
      Object.defineProperty({ ...request }, 'extra', { value: false }),
      {
        ...request,
        get command() {
          return read()
        },
      },
      new Proxy(request, { get: read }),
    ])
      expect(() => createSandboxPlan(context, invalid)).toThrow(TypeError)
    expect(
      sameSandboxPlan(plan, {
        ...plan,
        get command() {
          return read()
        },
      }),
    ).toBe(false)
    expect(reads).toBe(0)
  })

  it('binds every choice including runtime changes at the same revision, independent of key order', () => {
    const reordered = createSandboxPlan(
      { ...context, target: { distribution: 'Ubuntu-24.04', platform: 'wsl2' } },
      { interactive: false, command: request.command },
    )
    expect(sameSandboxPlan(plan, JSON.parse(JSON.stringify(reordered)))).toBe(true)
    for (const other of [
      ...[
        { scope: 'other' },
        { sessionId: 'session-2' },
        { birth: 'e'.repeat(64) },
        { runtimeSha256: 'e'.repeat(64) },
        { revision: 'e'.repeat(40) },
        { target: { platform: 'linux' } },
        { target: { platform: 'wsl2', distribution: 'Debian' } },
      ].map((change) => createSandboxPlan({ ...context, ...change } as SandboxContext, request)),
      createSandboxPlan(context, { ...request, interactive: true }),
      createSandboxPlan(context, { ...request, command: request.command.trim() }),
      createSandboxPlan(context, { ...request, timeoutMs: 20 }),
    ]) {
      expect(other.digest).not.toBe(plan.digest)
      expect(sameSandboxPlan(plan, other)).toBe(false)
    }
    const altered = { ...plan, command: 'different' }
    expect(sameSandboxPlan(plan, altered)).toBe(false)
    expect(sameSandboxPlan(altered, altered)).toBe(false)
    expect(sameSandboxPlan(plan, { ...plan, env: {} })).toBe(false)
    expect(() => sandboxSummary(altered)).toThrow(TypeError)
  })
})

describe('current run policy evidence', () => {
  const runId = '1'.repeat(64)
  const receipt: SandboxReceipt = { ...sandboxSummary(plan), runId, launched: true, treeDrained: true }
  const evidence: SandboxEvidence = {
    runId,
    digest: plan.digest,
    target: context.target,
    revision: context.revision,
    runtimeSha256: context.runtimeSha256,
    commandSha256: hash(request.command),
    systemd: {
      memoryBytes: 805306368,
      swapBytes: 0,
      tasks: 96,
      cpuQuotaMicros: 150000,
      cpuPeriodMicros: 100000,
      uid: 1000,
    },
    bwrap: { cwd: '/workspace', workspace: 'read-only', network: 'isolated', tmpBytes: 67108864 },
    stdin: 'closed',
    streamBytes: 1048576,
  }

  it('requires separate matching evidence for both stdin modes after a JSON round trip', () => {
    expect(verifySandboxReceipt(plan, runId, JSON.parse(JSON.stringify(receipt)), evidence)).toBe(true)
    const live = createSandboxPlan(context, { ...request, interactive: true, timeoutMs: 1234 })
    const terminal = { ...receipt, ...sandboxSummary(live) }
    const observed = { ...evidence, digest: live.digest }
    expect(verifySandboxReceipt(live, runId, terminal, observed)).toBe(false)
    expect(verifySandboxReceipt(live, runId, terminal, { ...observed, stdin: 'pipe' })).toBe(true)
  })

  it('rejects assertions, stale runs, unconfirmed launches and copied policy fields', () => {
    const other = '2'.repeat(64)
    for (const claim of [
      null,
      'passed',
      { exitCode: 0 },
      { model: 'reviewer', verdict: 'passed' },
      receipt,
    ]) {
      expect(verifySandboxReceipt(plan, runId, receipt, claim)).toBe(false)
      if (claim !== receipt) expect(verifySandboxReceipt(plan, runId, claim, evidence)).toBe(false)
    }
    expect(verifySandboxReceipt(plan, other, receipt, evidence)).toBe(false)
    expect(verifySandboxReceipt(plan, '', { ...receipt, runId: '' }, { ...evidence, runId: '' })).toBe(false)
    expect(verifySandboxReceipt({ ...plan, digest: other }, runId, receipt, evidence)).toBe(false)
    for (const change of [
      { runId: other },
      { digest: other },
      { launched: false },
      { treeDrained: false },
      { birth: other },
      { recipe: 'node:script-v1' },
      { limits: { ...plan.limits, tasks: 95 } },
      { runtimeSha256: other },
      { revision: other },
      { timeoutMs: 1 },
      { limits: { ...plan.limits, tasks: 97 } },
    ])
      expect(verifySandboxReceipt(plan, runId, { ...receipt, ...change }, evidence)).toBe(false)
  })

  it('rejects each conflicting or missing supervisor observation even with a matching receipt', () => {
    for (const change of [
      { runId: 'other' },
      { digest: 'e'.repeat(64) },
      { target: { platform: 'linux' } },
      { target: { platform: 'wsl2', distribution: 'Debian' } },
      { runtimeSha256: 'd'.repeat(64) },
      { revision: 'e'.repeat(40) },
      { commandSha256: 'e'.repeat(64) },
      { stdin: 'pipe' },
      { streamBytes: 1 },
      { systemd: null },
      { bwrap: undefined },
      { exitCode: 0 },
      { shell: 'host' },
      ...[{ cwd: '/' }, { network: 'shared' }, { workspace: 'writable' }, { tmpBytes: 67108865 }].map(
        (value) => ({ bwrap: { ...evidence.bwrap, ...value } }),
      ),
    ])
      expect(verifySandboxReceipt(plan, runId, receipt, { ...evidence, ...change })).toBe(false)
  })

  it('accepts tighter cgroup ceilings and equivalent CPU periods without changing the approval', () => {
    const systemd = { ...evidence.systemd, memoryBytes: 536870912, tasks: 48, cpuQuotaMicros: 125000 }
    expect(verifySandboxReceipt(plan, runId, receipt, { ...evidence, systemd })).toBe(true)
    systemd.cpuQuotaMicros = 300000
    systemd.cpuPeriodMicros = 200000
    expect(verifySandboxReceipt(plan, runId, receipt, { ...evidence, systemd })).toBe(true)
  })

  it('rejects wider caps, unsafe uid, invalid counters and rounded-up CPU allowances', () => {
    for (const change of [
      { memoryBytes: 805306369 },
      { swapBytes: 1 },
      { tasks: 97 },
      { cpuQuotaMicros: 150001 },
      { cpuPeriodMicros: 99999 },
      { uid: 0xffffffff },
      { uid: 2 ** 32 },
      { cpuQuotaPercent: 150 },
      { cpuQuotaMicros: 3 * 2 ** 51 + 2, cpuPeriodMicros: 2 ** 52 + 1 },
      ...['memoryBytes', 'tasks', 'cpuQuotaMicros', 'cpuPeriodMicros', 'uid'].flatMap((key) =>
        [0, -1, 0.25, Infinity, 2 ** 53, '1', undefined].map((value) => ({ [key]: value })),
      ),
    ]) {
      const systemd = { ...evidence.systemd, ...change }
      expect(verifySandboxReceipt(plan, runId, receipt, { ...evidence, systemd })).toBe(false)
    }
  })
})
