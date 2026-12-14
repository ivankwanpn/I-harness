import { it, expect } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const gateway = process.env.IH_AUDIT_GATEWAY,
  portable = process.env.IH_NEO_INSTRUCTIONS_PORTABLE
const cli = portable
  ? path.join(portable, 'resources/app/cli.mjs')
  : fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const node = portable ? path.join(portable, 'resources/node/node.exe') : process.execPath
async function fixture() {
  const home = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-guides-')),
    workspace = path.join(home, 'project')
  await mkdir(path.join(workspace, 'src/deep'), { recursive: true })
  await mkdir(path.join(workspace, 'dest'))
  await mkdir(path.join(workspace, 'unrelated'))
  const put = (file, text) => writeFile(path.join(workspace, file), text)
  await put('AGENTS.md', 'ROOT_GUIDE_ONE')
  await put('src/AGENTS.md', 'SOURCE_GUIDE')
  await put('src/deep/CLAUDE.md', 'INNER_GUIDE')
  await put('dest/AGENTS.override.md', 'DESTINATION_GUIDE')
  await put('unrelated/AGENTS.md', 'SIBLING_GUIDE')
  await put('src/deep/data.txt', 'one\n')
  async function invoke(srv, command, args, stream = false) {
    const { stdout } = await promisify(execFile)(
      node,
      [
        '--no-experimental-sqlite',
        cli,
        command,
        '--workspace',
        workspace,
        '--session',
        'main',
        stream ? '--stream-json' : '--json',
        ...args,
      ],
      {
        env: {
          ...process.env,
          IH_NEO_RUNTIME: portable ? path.join(home, 'missing') : gateway,
          IH_NEO_HOME: path.join(home, 'state'),
          IH_CONFIG_DIR: path.join(home, 'config'),
          IH_NEO_MODEL: 'fixture',
          IH_NEO_PROTOCOL: 'chat',
          IH_NEO_BASE_URL: srv?.baseUrl ?? 'http://127.0.0.1:1',
          IH_NEO_API_KEY: 'fixture',
          IH_NEO_INSTRUCTION_BYTES: '32768',
        },
        windowsHide: true,
        timeout: 25000,
      },
    )
    return stream ? stdout.trim().split(/\r?\n/).map(JSON.parse) : JSON.parse(stdout)
  }
  return { home, workspace, put, invoke }
}
it.skipIf(!gateway)(
  'pins root context across a tool round trip and refreshes it for the next input, preserving authored history',
  async () => {
    const f = await fixture(),
      packets = []
    const peer = await startLocalModels({
      async handleTool({ body }) {
        packets.push(body)
        if (packets.length === 1) {
          await f.put('AGENTS.md', 'ROOT_GUIDE_TWO')
          return { tool: 'read_file', id: 'source', args: { path: './src/deep/data.txt' } }
        }
        return { text: 'done' }
      },
    })
    try {
      const stream = await f.invoke(peer, 'ask', ['--input-id', 'one', 'Read the example.'], true)
      expect(
        stream.some(
          (i) => i.type === 'project/instructions' && i.action === 'turn' && i.files[0]?.path === 'AGENTS.md',
        ),
      ).toBe(true)
      expect(
        await f.invoke(peer, 'ask', ['--input-id', 'two', 'Continue with the updated project rules.']),
      ).toMatchObject({ input: { status: 'completed' } })
      expect(packets).toHaveLength(3)
      const first = packets[0].messages.find((m) => m.role === 'user')
      expect(first.content[0].text).toContain('ROOT_GUIDE_ONE')
      expect(first.content[1].text).toBe('Read the example.')
      expect(packets[1].messages.find((m) => m.role === 'user')).toEqual(first)
      expect(packets[2].messages.find((m) => m.role === 'user').content[0].text).toContain('ROOT_GUIDE_TWO')
      expect(JSON.stringify(packets[0])).not.toContain('SOURCE_GUIDE')
      const data = JSON.parse(packets[1].messages.find((m) => m.role === 'tool').content)
      expect(data.modelContext.files.map((r) => r.text)).toEqual(['SOURCE_GUIDE', 'INNER_GUIDE'])
      expect(data.content).toBe('one\n')
      expect(JSON.stringify(packets)).not.toContain('SIBLING_GUIDE')
      const history = await f.invoke(null, 'history', [])
      expect(history.inputs.map((i) => i.text)).toEqual([
        'Read the example.',
        'Continue with the updated project rules.',
      ])
      expect(history.messages.find((m) => m.role === 'user').content).toBe('Read the example.')
      const current = await f.invoke(null, 'instructions', ['--path', 'src/deep/data.txt'])
      expect(current.files.map((r) => r.text)).toEqual(['ROOT_GUIDE_TWO', 'SOURCE_GUIDE', 'INNER_GUIDE'])
    } finally {
      await peer.close()
    }
  },
  25000,
)
it.skipIf(!gateway)(
  'publishes a move once and delivers both directories’ guidance from the resulting proposal commit in the natural next step',
  async () => {
    const f = await fixture(),
      packets = []
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Guide fixture',
          '-c',
          'user.email=fixture@invalid.test',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { cwd: f.workspace, windowsHide: true, encoding: 'utf8' },
      )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'seed')
    const base = git('rev-parse', 'HEAD').trim()
    await f.put('AGENTS.md', 'WORKTREE_ONLY')
    await f.put('dest/AGENTS.override.md', 'WORKTREE_DESTINATION_ONLY')
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/deep/data.txt',
      '*** Move to: dest/data.txt',
      '@@',
      '-one',
      '+two',
      '*** End Patch',
    ].join('\n')
    const peer = await startLocalModels({
      handleTool({ body }) {
        packets.push(body)
        if (packets.length === 1)
          return { tool: 'apply_patch', id: 'move-once', args: { revision: base, input: patch } }
        return { text: 'moved' }
      },
    })
    try {
      const out = await f.invoke(peer, 'ask', ['--propose', '--input-id', 'move', 'Move the data file.'])
      expect(out.input.status).toBe('completed')
      expect(packets).toHaveLength(2)
      expect(JSON.stringify(packets[0])).toContain('ROOT_GUIDE_ONE')
      expect(JSON.stringify(packets)).not.toContain('WORKTREE_ONLY')
      expect(JSON.stringify(packets)).not.toContain('WORKTREE_DESTINATION_ONLY')
      const history = await f.invoke(null, 'history', ['--events']),
        results = history.events.filter((e) => e.fact.type === 'tool/result').map((e) => e.fact)
      expect(results).toHaveLength(1)
      expect(results[0].errorCode).toBeUndefined()
      const receipt = JSON.parse(results[0].content),
        visible = JSON.parse(packets[1].messages.find((m) => m.role === 'tool').content)
      expect(visible.modelContext.files.map((r) => r.text).sort()).toEqual([
        'DESTINATION_GUIDE',
        'INNER_GUIDE',
        'SOURCE_GUIDE',
      ])
      expect(JSON.parse(results[0].modelContext)).toEqual(visible.modelContext)
      expect(receipt).not.toHaveProperty('modelContext')
      expect(receipt.changes).toMatchObject([
        { kind: 'move', path: 'src/deep/data.txt', to: 'dest/data.txt' },
      ])
      const status = await f.invoke(null, 'patch-status', [
        '--request',
        String(results[0].request),
        '--call-id',
        'move-once',
      ])
      expect(status.publication).toBe('confirmed')
      expect(status.receipt.changes).toEqual(receipt.changes)
      expect(git('rev-parse', 'HEAD').trim()).toBe(base)
      expect(await readFile(path.join(f.workspace, 'src/deep/data.txt'), 'utf8')).toBe('one\n')
      const preview = await f.invoke(null, 'instructions', ['--path', 'dest/data.txt'])
      expect(preview.kind).toBe('proposal')
      expect(preview.files.map((r) => r.text)).toEqual(['ROOT_GUIDE_ONE', 'DESTINATION_GUIDE'])
    } finally {
      await peer.close()
    }
  },
  25000,
)
