import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const runtime = process.env.IH_AUDIT_GATEWAY

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-verification-toggle-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'repo')
  const home = path.join(scratch.path, 'state')
  vi.stubEnv('IH_CONFIG_DIR', path.join(scratch.path, 'settings'))
  await mkdir(workspace)
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (args, input = '') =>
    execFileSync('git', args, { cwd: workspace, env, input, encoding: 'utf8', windowsHide: true }).trim()
  git(['init', '-q', '--template=', '--object-format=sha1'])
  // A proposal needs a base revision. Seed only this fixture's empty tree and synthetic HEAD.
  const tree = git(['mktree'])
  const actor = 'Fixture <fixture@example.invalid> 1700000000 +0000'
  const base = git(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    'tree ' + tree + '\nauthor ' + actor + '\ncommitter ' + actor + '\n\nFixture\n',
  )
  git(['update-ref', 'HEAD', base])
  return {
    open: (toolPackages = []) => localWorkspace(workspace, { home, runtime, toolPackages }),
    // Only observe model requests. The verifier is never invoked.
    verifyNode: path.join(scratch.path, 'linux-node'),
  }
}

async function toggle(ws, action) {
  const { snapshot } = await ws.extensions.read()
  await ws.extensions.change({
    operationId: randomUUID(),
    expectedRevision: snapshot.revision,
    bundleId: 'verification',
    action,
  })
}

it.skipIf(!runtime).each([
  { tool: 'start_tests', background: true },
  { tool: 'verify_tests', background: false },
])(
  'keeps $tool and its guidance in sync across reopen',
  async ({ tool, background }) => {
    const { open, verifyNode } = await fixture()
    const names = ['start_tests', 'verify_tests']
    async function observe(ws, inputId, allowLiveTools = true) {
      const loc = ws.location('proposal', { propose: true, verifyNode })
      const requests = []
      const model = {
        binding: { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) },
        async generate({ tools, instructions }, emit) {
          requests.push({
            offered: tools.map((t) => t.name).filter((name) => names.includes(name)),
            mentioned: names.filter((name) => instructions.includes(name)),
          })
          emit('Proposal noted.')
          return { type: 'end' }
        },
      }
      const backgroundJobs = background ? ws.backgroundJobs() : undefined
      try {
        await withResource(await loc.writer(inputId !== 'initial'), async (writer) =>
          withResource(await loc.execute(writer, model, { backgroundJobs }), async (run) => {
            await run.submit(inputId, 'Describe this proposal.', model, allowLiveTools)
            expect((await run.session.settled(inputId)).status).toBe('completed')
          }),
        )
      } finally {
        await backgroundJobs?.close()
      }
      expect(requests).toHaveLength(1)
      return requests[0]
    }

    const actual = {}
    await withResource(await open(), async (ws) => {
      actual.initial = await observe(ws, 'initial')
      actual.readOnly = await observe(ws, 'read-only', false)
      await toggle(ws, 'disable')
      actual.disabled = await observe(ws, 'disabled')
    })
    await withResource(await open(), async (ws) => {
      actual.reopened = await observe(ws, 'reopened')
      await toggle(ws, 'enable')
      actual.reenabled = await observe(ws, 'reenabled')
    })
    const enabled = { offered: [tool], mentioned: [tool] }
    const disabled = { offered: [], mentioned: [] }
    expect(actual).toEqual({
      initial: enabled,
      readOnly: disabled,
      disabled,
      reopened: disabled,
      reenabled: enabled,
    })
  },
  30000,
)

it.skipIf(!runtime)(
  'keeps native verification guidance out of ordinary sessions with a custom start_tests',
  async () => {
    const { open } = await fixture()
    const definition = {
      name: 'start_tests',
      description: 'Read the fixture test schedule.',
      inputSchema: { type: 'object' },
    }
    const custom = {
      id: 'test-schedule',
      tools: [{ definition, effect: 'read', requiresLiveAdmission: false }],
      mount: () => ({ execute: () => ({ content: 'No tests scheduled.' }) }),
    }
    async function observe(id, toolPackages) {
      return withResource(await open(toolPackages), async (ws) => {
        const loc = ws.location(id)
        const requests = []
        const model = {
          binding: { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) },
          async generate({ tools, instructions }, emit) {
            requests.push({ offered: tools.filter((t) => t.name === 'start_tests'), instructions })
            emit('Workspace noted.')
            return { type: 'end' }
          },
        }
        await withResource(ws.backgroundJobs(), async (backgroundJobs) =>
          withResource(await loc.writer(false), async (writer) =>
            withResource(await loc.execute(writer, model, { backgroundJobs }), async (run) => {
              await run.submit('first', 'Describe this workspace.', model, false)
              expect((await run.session.settled('first')).status).toBe('completed')
            }),
          ),
        )
        expect(requests).toHaveLength(1)
        return requests[0]
      })
    }
    const ordinary = await observe('ordinary', [])
    const extended = await observe('extended', [custom])
    expect(ordinary.offered).toEqual([])
    expect(extended.offered).toMatchObject([definition])
    expect(extended.instructions).not.toMatch(/\b(?:start_tests|verify_tests)\b/)
    expect(extended.instructions).toBe(ordinary.instructions)
  },
  20000,
)
