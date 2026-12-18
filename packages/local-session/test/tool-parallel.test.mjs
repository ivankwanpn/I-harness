import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished } from 'vitest'

const definition = {
  name: 'fixture_read',
  description: 'Read a fixture value by identifier.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: { type: 'string' } },
  },
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

it.each([
  ['default serial', undefined, 1],
  ['host opt-in maxParallelToolCalls: 2', 2, 2],
])(
  'runs a native provider tool batch through localWorkspace (%s) with proven overlap only when opted in',
  async (_, maxParallelToolCalls, expectedMax) => {
    const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-tool-parallel-'))
    onTestFinished(() => root.remove())
    const folder = path.join(root.path, 'workspace')
    await mkdir(folder)
    const gates = new Map(
      ['a', 'b'].map((id) => {
        const started = Promise.withResolvers(),
          release = Promise.withResolvers()
        return [id, { started, release }]
      }),
    )
    const startedIds = []
    let active = 0,
      maxActive = 0
    const fixturePackage = {
      id: 'parallel-fixture',
      tools: [{ definition, effect: 'read', concurrencySafe: true }],
      mount: () => ({
        async execute(_name, args) {
          startedIds.push(args.id)
          active++
          maxActive = Math.max(maxActive, active)
          const gate = gates.get(args.id)
          gate.started.resolve()
          await gate.release.promise
          active--
          return { content: `result:${args.id}` }
        },
      }),
    }
    const ws = await localWorkspace(folder, {
      home: path.join(root.path, 'home'),
      toolPackages: [fixturePackage],
      ...(maxParallelToolCalls !== undefined && { maxParallelToolCalls }),
    })
    onTestFinished(() => ws.close())
    const requests = []
    let turn = 0
    const binding = { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) }
    const model = {
      binding,
      async generate(request) {
        requests.push(request.tools.map((tool) => tool.name))
        if (turn++ === 0)
          return {
            type: 'tools',
            calls: [
              { id: 'a', name: 'fixture_read', argumentsJson: JSON.stringify({ id: 'a' }) },
              { id: 'b', name: 'fixture_read', argumentsJson: JSON.stringify({ id: 'b' }) },
            ],
          }
        return { type: 'end' }
      },
    }
    try {
      await withResource(await ws.location('parallel').writer(false), async (writer) =>
        withResource(await ws.location('parallel').execute(writer, model, {}), async (run) => {
          await run.submit('parallel-turn', 'Read both fixture values in one native batch.', model, true)
          await gates.get('a').started.promise
          if (expectedMax === 2) {
            await gates.get('b').started.promise
            expect(maxActive).toBe(2)
            expect(startedIds).toEqual(['a', 'b'])
            gates.get('a').release.resolve()
            gates.get('b').release.resolve()
          } else {
            await tick()
            await tick()
            expect(startedIds).toEqual(['a'])
            expect(maxActive).toBe(1)
            gates.get('a').release.resolve()
            await gates.get('b').started.promise
            expect(maxActive).toBe(1)
            gates.get('b').release.resolve()
          }
          expect((await run.session.settled('parallel-turn')).status).toBe('completed')
        }),
      )
      expect(maxActive).toBe(expectedMax)
      expect(requests[0]).toContain('fixture_read')
      expect(requests[0]).toContain('get_tool_details')
      expect(startedIds).toEqual(['a', 'b'])
    } finally {
      for (const gate of gates.values()) gate.release.resolve()
    }
  },
)

it('rejects an invalid localWorkspace maxParallelToolCalls option', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-tool-parallel-invalid-'))
  onTestFinished(() => root.remove())
  const folder = path.join(root.path, 'workspace')
  await mkdir(folder)
  for (const value of [0, -2, 1.5]) {
    await expect(
      localWorkspace(folder, { home: path.join(root.path, 'home'), maxParallelToolCalls: value }),
    ).rejects.toMatchObject({ code: 'INVALID_TOOL_PARALLELISM' })
  }
})
