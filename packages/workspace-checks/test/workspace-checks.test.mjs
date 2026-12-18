import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import {
  WORKSPACE_CHECK_TOOL_NAME,
  WORKSPACE_CHECK_UNCONFINED_WARNING,
  createWorkspaceCheckRunner,
  validateCheckCatalog,
} from '@ih-neo/workspace-checks'

const fixture = [
  "import { appendFileSync, writeFileSync } from 'node:fs'",
  "import { spawn } from 'node:child_process'",
  "import { fileURLToPath } from 'node:url'",
  "const mode = process.argv[2]",
  "const args = process.argv.slice(3)",
  "if (mode === 'pass') {",
  "  if (args[0]) appendFileSync(args[0], 'run\\n')",
  "  console.log('fixture pass stdout'); console.error('fixture pass stderr'); process.exit(0)",
  "}",
  "if (mode === 'fail') {",
  "  console.log('fixture fail stdout'); console.error('fixture fail stderr'); process.exit(7)",
  "}",
  "if (mode === 'args') { console.log(JSON.stringify(args)); process.exit(0) }",
  "if (mode === 'flood') { process.stdout.write('O'.repeat(5000)); process.stderr.write('E'.repeat(5000)); process.exit(0) }",
  "if (mode === 'ready-hang') { writeFileSync(args[0], String(process.pid)); setInterval(() => {}, 1000) }",
  "if (mode === 'tree') {",
  "  const grandchild = fileURLToPath(new URL('./grandchild.mjs', import.meta.url))",
  "  spawn(process.execPath, [grandchild, args[0]], { stdio: 'ignore' })",
  "  setInterval(() => {}, 1000)",
  "}",
  "if (mode === 'env') { console.log(JSON.stringify(process.env)); process.exit(0) }",
  '',
].join('\n')
const grandchild = [
  "import { writeFileSync } from 'node:fs'",
  'writeFileSync(process.argv[2], String(process.pid))',
  'setInterval(() => {}, 1000)',
  '',
].join('\n')

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if (await predicate()) return
    } catch {
      // Retry until deadline.
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fixture condition.')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function isAlive(pid) {
  try {
    process.kill(pid, 0)
    if (process.platform === 'linux') {
      const state = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
      if (state && /\sZ\s/.test(state)) return false
    }
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function forceCleanup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

describe('@ih-neo/workspace-checks unconfined pilot', () => {
  let temp
  let ws
  let marker
  let checks
  let runner

  beforeEach(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'neo-workspace-checks-'))
    ws = path.join(temp, 'workspace')
    await mkdir(ws)
    await writeFile(path.join(ws, 'fixture.mjs'), fixture)
    await writeFile(path.join(ws, 'grandchild.mjs'), grandchild)
    marker = path.join(temp, 'marker.txt')
    checks = [
      { id: 'pass', title: 'Passing fixture', description: 'Writes a marker then exits zero.', argv: ['node', 'fixture.mjs', 'pass', marker] },
      { id: 'fail', title: 'Failing fixture', argv: ['node', 'fixture.mjs', 'fail'] },
    ]
    runner = createWorkspaceCheckRunner({
      workspace: ws,
      checks,
      approve: async () => true,
      limits: { maxOutputBytes: 1024, defaultTimeoutMs: 5000, maxTimeoutMs: 10000 },
    })
    onTestFinished(() => rm(temp, { recursive: true, force: true }))
  })

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true })
  })

  it('exports the tool contract and validates/freezes an operator-authored catalog', () => {
    expect(WORKSPACE_CHECK_TOOL_NAME).toBe('run_workspace_check')
    expect(WORKSPACE_CHECK_UNCONFINED_WARNING).toMatch(/^UNCONFINED:/)
    expect(WORKSPACE_CHECK_UNCONFINED_WARNING).toMatch(/not sandboxed/i)
    const source = [
      {
        id: 'unit',
        title: 'Unit tests',
        description: 'fixed catalog',
        argv: ['node', 'fixture.mjs', 'pass'],
        timeoutMs: 2000,
      },
    ]
    const validated = validateCheckCatalog(source)
    expect(Object.isFrozen(validated)).toBe(true)
    expect(Object.isFrozen(validated[0])).toBe(true)
    expect(Object.isFrozen(validated[0].argv)).toBe(true)
    source[0].argv.push('mutated')
    source[0].title = 'mutated'
    source.push({ id: 'extra', title: 'Extra', argv: ['node', 'x'] })
    expect(validated).toEqual([
      { id: 'unit', title: 'Unit tests', description: 'fixed catalog', argv: ['node', 'fixture.mjs', 'pass'], timeoutMs: 2000 },
    ])

    const bad = [
      null,
      {},
      [{ id: 'UPPER', title: 'Bad id', argv: ['node'] }],
      [{ id: 'dup', title: 'One', argv: ['node'] }, { id: 'dup', title: 'Two', argv: ['node'] }],
      [{ id: 'empty', title: 'Empty argv', argv: [] }],
      [{ id: 'emptyarg', title: 'Empty arg', argv: ['node', ''] }],
      [{ id: 'numarg', title: 'Number arg', argv: ['node', 4] }],
      [{ id: 'nul', title: 'NUL arg', argv: ['node', 'a\0b'] }],
      [{ id: 'bare', title: 'Bare executable', argv: ['echo', 'hi'] }],
      [{ id: 'shellname', title: 'Shell fragment executable', argv: ['node; echo pwned'] }],
      [{ id: 'cwd', title: 'Cwd field', argv: ['node'], cwd: '..' }],
      [{ id: 'shell', title: 'Shell field', argv: ['node'], shell: true }],
      [{ id: 'env', title: 'Env field', argv: ['node'], env: { A: 'B' } }],
      [{ id: 'notitle', title: '   ', argv: ['node'] }],
      [{ id: 'baddesc', title: 'Bad description', argv: ['node'], description: 7 }],
      [{ id: 'zero', title: 'Zero timeout', argv: ['node'], timeoutMs: 0 }],
      [{ id: 'huge', title: 'Huge timeout', argv: ['node'], timeoutMs: 999999 }],
    ]
    for (const catalog of bad) expect(() => validateCheckCatalog(catalog)).toThrow(TypeError)
    expect(() => createWorkspaceCheckRunner({ workspace: ws, checks: bad[9], approve: () => true })).toThrow(TypeError)
    expect(() => createWorkspaceCheckRunner({ workspace: ws, checks: [], node: 'node' })).toThrow(TypeError)
    expect(() => createWorkspaceCheckRunner({ workspace: ws, checks: [], approve: 'yes' })).toThrow(TypeError)
    expect(() => createWorkspaceCheckRunner({ workspace: path.join(temp, 'absent'), checks: [] })).toThrow(TypeError)
  })

  it('keeps the catalog immutable after construction and accepts an empty disabled catalog', async () => {
    const catalog = [{ id: 'pass', title: 'Passing fixture', description: 'Writes a marker then exits zero.', argv: ['node', 'fixture.mjs', 'pass', marker] }]
    const r = createWorkspaceCheckRunner({ workspace: ws, checks: catalog, approve: () => true })
    catalog[0].argv[2] = 'fail'
    catalog[0].argv.push('tampered')
    catalog.push({ id: 'evil', title: 'Evil', argv: ['node', 'fixture.mjs', 'pass', marker] })
    expect(r.catalog().map((c) => c.id)).toEqual(['pass'])
    expect(r.catalog()[0].argv).toEqual(['node', 'fixture.mjs', 'pass', marker])
    expect((await r.run('pass')).status).toBe('passed')
    expect(await readFile(marker, 'utf8')).toBe('run\n')
    expect((await r.run('evil')).status).toBe('unavailable')

    const empty = createWorkspaceCheckRunner({ workspace: ws, checks: [], approve: () => true })
    expect(empty.catalog()).toEqual([])
    const receipt = await empty.run('pass')
    expect(receipt).toMatchObject({ status: 'unavailable', reason: 'unknown-check', checkId: 'pass', closeObserved: null })
  })

  it('really runs fixed node scripts and reports truthful passed/failed receipts', async () => {
    const real = realpathSync.native(ws)
    const passed = await runner.run('pass')
    expect(passed).toMatchObject({
      kind: 'workspace-check-receipt',
      unconfined: true,
      checkId: 'pass',
      title: 'Passing fixture',
      status: 'passed',
      exitCode: 0,
      signal: null,
      stdout: 'fixture pass stdout\n',
      stderr: 'fixture pass stderr\n',
      stdoutTruncated: false,
      stderrTruncated: false,
      truncated: false,
      closeObserved: true,
      reason: null,
      error: null,
      cwd: real,
      warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
    })
    expect(passed.argv).toEqual([process.execPath, 'fixture.mjs', 'pass', marker])
    expect(passed.commandDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(passed.durationMs).toBeGreaterThanOrEqual(0)
    expect(await readFile(marker, 'utf8')).toBe('run\n')
    expect(runner.approvalRequestFor('pass')).toMatchObject({
      checkId: 'pass', title: 'Passing fixture', description: 'Writes a marker then exits zero.',
      argv: [process.execPath, 'fixture.mjs', 'pass', marker], cwd: real, unconfined: true,
      timeoutMs: 5000,
      warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
    })
    expect(runner.approvalRequestFor('missing')).toBeNull()

    const failed = await runner.run('fail')
    expect(failed).toMatchObject({ status: 'failed', exitCode: 7, signal: null, closeObserved: true, stdout: 'fixture fail stdout\n', stderr: 'fixture fail stderr\n' })
    expect(failed.commandDigest).not.toBe(passed.commandDigest)
  })

  it('passes shell metacharacters as literal argv and never invokes a shell', async () => {
    const injected = path.join(ws, 'injected.txt')
    const literal = ['; echo PWNED', '$(echo substituted)', '`echo backtick`', 'a && echo AND', '> injected.txt', '"quoted"']
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'literal', title: 'Literal argv', argv: ['node', 'fixture.mjs', 'args', ...literal] }],
      approve: () => true,
    })
    const receipt = await r.run('literal')
    expect(receipt.status).toBe('passed')
    expect(JSON.parse(receipt.stdout)).toEqual(literal)
    expect(existsSync(injected)).toBe(false)
  })

  it('bounds stdout and stderr independently and marks truncation without silently dropping it', async () => {
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'flood', title: 'Flood output', argv: ['node', 'fixture.mjs', 'flood'] }],
      approve: () => true,
      limits: { maxOutputBytes: 64 },
    })
    const receipt = await r.run('flood')
    expect(receipt.status).toBe('passed')
    expect(receipt.stdout).toBe('O'.repeat(64))
    expect(receipt.stderr).toBe('E'.repeat(64))
    expect(receipt.stdoutTruncated).toBe(true)
    expect(receipt.stderrTruncated).toBe(true)
    expect(receipt.truncated).toBe(true)
    expect(receipt.closeObserved).toBe(true)
  })

  it('requires fresh approval for every invocation; denial/unavailable/missing callbacks never spawn', async () => {
    const requests = []
    let decision = true
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks,
      approve: async (request, context) => {
        requests.push({ request, signal: context.signal })
        return decision
      },
    })
    decision = true
    expect((await r.run('pass')).status).toBe('passed')
    decision = false
    const denied = await r.run('pass')
    expect(denied).toMatchObject({ status: 'denied', reason: 'approval-denied', closeObserved: null, exitCode: null, stdout: '' })
    expect(requests).toHaveLength(2)
    expect(requests[0].request).not.toBe(requests[1].request)
    expect(requests[0].request).toMatchObject({ checkId: 'pass', title: 'Passing fixture', cwd: realpathSync.native(ws), unconfined: true })
    expect(Object.isFrozen(requests[0].request)).toBe(true)
    expect(Object.isFrozen(requests[0].request.argv)).toBe(true)
    expect(await readFile(marker, 'utf8')).toBe('run\n')

    // Unknown id: no approval prompt and no spawn.
    const before = requests.length
    expect((await r.run('nope')).status).toBe('unavailable')
    expect(requests).toHaveLength(before)

    const noApproval = createWorkspaceCheckRunner({ workspace: ws, checks })
    const missing = await noApproval.run('pass')
    expect(missing).toMatchObject({ status: 'denied', reason: 'approval-unavailable', closeObserved: null })
    const throwing = createWorkspaceCheckRunner({ workspace: ws, checks, approve: async () => { throw new Error('UI closed') } })
    const errored = await throwing.run('pass')
    expect(errored).toMatchObject({ status: 'denied', reason: 'approval-error', closeObserved: null })
    expect(await readFile(marker, 'utf8')).toBe('run\n')
  })

  it('rejects stderr for spawn failures without throwing or hanging', async () => {
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'missing-bin', title: 'Missing executable', argv: [path.join(ws, 'no-such-executable.exe')] }],
      approve: () => true,
    })
    const receipt = await r.run('missing-bin')
    expect(receipt.status).toBe('spawn-error')
    expect(receipt.exitCode).toBeNull()
    expect(receipt.signal).toBeNull()
    expect(receipt.error).toBeTruthy()
    expect(receipt.closeObserved).toBe(false)
    expect(receipt.stdout).toBe('')
  })

  it('constructs a minimal allowlisted environment with no inherited credentials', async () => {
    const saved = new Map()
    const secrets = {
      IH_WORKSPACE_CHECK_SECRET: 'top-secret-value',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
      OPENAI_API_KEY: 'sk-test-secret',
      GITHUB_TOKEN: 'ghp_test_secret',
      SSH_AUTH_SOCK: 'ssh-agent-secret',
    }
    for (const [key, value] of Object.entries(secrets)) {
      saved.set(key, process.env[key])
      process.env[key] = value
    }
    onTestFinished(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'env', title: 'Inspect environment', argv: ['node', 'fixture.mjs', 'env'] }],
      approve: () => true,
    })
    const receipt = await r.run('env')
    expect(receipt.status).toBe('passed')
    const env = JSON.parse(receipt.stdout)
    for (const key of [...Object.keys(secrets), 'HOME', 'NODE_OPTIONS', 'NODE_PATH', 'HTTP_PROXY', 'HTTPS_PROXY']) {
      expect(env).not.toHaveProperty(key)
    }
    expect(receipt.stdout).not.toContain('top-secret-value')
    if (process.platform !== 'win32') {
      const allowed = new Set(['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP'])
      for (const key of Object.keys(env)) expect(allowed.has(key)).toBe(true)
    } else {
      // Windows/Node adds non-secret profile/path basics (USERPROFILE, USERNAME, PATH, ...) to a
      // child environment block even when they are absent from the explicit allowlist.
      expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
      expect(env).not.toHaveProperty('OPENAI_API_KEY')
      expect(receipt.stdout).not.toContain('aws-secret-value')
      expect(receipt.stdout).not.toContain('ghp_test_secret')
    }
  })

  it('cancels already-aborted runs without approval/spawn and aborts a live process tree', async () => {
    const ready = path.join(temp, 'ready.pid')
    let approved = 0
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'hang', title: 'Hang until cancelled', argv: ['node', 'fixture.mjs', 'ready-hang', ready] }],
      approve: async () => { approved++; return true },
      limits: { maxTimeoutMs: 10000 },
    })
    const pre = new AbortController()
    pre.abort()
    const skipped = await r.run('hang', { signal: pre.signal })
    expect(skipped).toMatchObject({ status: 'cancelled', reason: 'aborted-before-approval', closeObserved: null })
    expect(approved).toBe(0)
    expect(existsSync(ready)).toBe(false)

    const abort = new AbortController()
    const running = r.run('hang', { signal: abort.signal })
    await waitFor(async () => existsSync(ready))
    const pid = Number(await readFile(ready, 'utf8'))
    expect(await isAlive(pid)).toBe(true)
    abort.abort()
    const receipt = await running
    try {
      expect(receipt.status).toBe('cancelled')
      expect(receipt.closeObserved).toBe(true)
      await waitFor(async () => !(await isAlive(pid)))
    } finally {
      await forceCleanup(pid)
    }
  }, 15000)

  it('times out and kills the whole process tree (node fixture + spawned grandchild)', async () => {
    const pidfile = path.join(temp, 'tree.pid')
    const r = createWorkspaceCheckRunner({
      workspace: ws,
      checks: [{ id: 'tree', title: 'Tree hang', argv: ['node', 'fixture.mjs', 'tree', pidfile], timeoutMs: 900 }],
      approve: () => true,
      limits: { maxTimeoutMs: 10000 },
    })
    const running = r.run('tree')
    let pid
    try {
      await waitFor(async () => existsSync(pidfile) && (await readFile(pidfile, 'utf8')).trim().length > 0)
      pid = Number(await readFile(pidfile, 'utf8'))
      expect(Number.isInteger(pid)).toBe(true)
      expect(await isAlive(pid)).toBe(true)
      const receipt = await running
      expect(receipt.status).toBe('timeout')
      expect(receipt.reason).toBe('timeout')
      expect(receipt.closeObserved).toBe(true)
      expect(receipt.truncated).toBe(false)
      await waitFor(async () => !(await isAlive(pid)))
      expect(await isAlive(pid)).toBe(false)
    } finally {
      await forceCleanup(pid)
    }
  }, 15000)

  it('rejects a replaced workspace before approval/spawn (pins identity, not just path text)', async () => {
    const pin = path.join(temp, 'pin')
    await mkdir(pin)
    const fixtureAbs = path.join(ws, 'fixture.mjs')
    const r = createWorkspaceCheckRunner({
      workspace: pin,
      checks: [{ id: 'pass', title: 'Pass', argv: ['node', fixtureAbs, 'pass', marker] }],
      approve: async () => { throw new Error('must not ask approval for unavailable workspace') },
    })
    expect(r.workspace).toBe(realpathSync.native(pin))
    await rename(pin, path.join(temp, 'pin-old'))
    await mkdir(pin)
    const receipt = await r.run('pass')
    expect(receipt).toMatchObject({ status: 'unavailable', reason: 'workspace-changed', closeObserved: null })
    expect(existsSync(marker)).toBe(false)
  })

  it('resolves a symlinked workspace to its canonical real cwd', async () => {
    const realDir = path.join(temp, 'real-project')
    const linkDir = path.join(temp, 'linked-project')
    await mkdir(realDir)
    await writeFile(path.join(realDir, 'fixture.mjs'), fixture)
    const type = process.platform === 'win32' ? 'junction' : 'dir'
    try {
      await (await import('node:fs/promises')).symlink(realDir, linkDir, type)
    } catch (error) {
      // Some Windows CI accounts lack symlink/junction privileges; canonicalization is covered by r.workspace.
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) return
      throw error
    }
    const r = createWorkspaceCheckRunner({
      workspace: linkDir,
      checks: [{ id: 'pass', title: 'Pass', argv: ['node', 'fixture.mjs', 'pass', marker] }],
      approve: () => true,
    })
    expect(r.workspace).toBe(await realpath(realDir))
    const receipt = await r.run('pass')
    expect(receipt).toMatchObject({ status: 'passed', cwd: await realpath(realDir) })
    expect(await readFile(marker, 'utf8')).toBe('run\n')
  })
})
