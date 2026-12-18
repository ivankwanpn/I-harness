import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { findTextJournalInput } from '@ih-neo/commit-log-journal'

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '',
      err = ''
    child.stdout.setEncoding('utf8').on('data', (s) => (out += s))
    child.stderr.setEncoding('utf8').on('data', (s) => (err += s))
    child.once('error', reject)
    child.once('close', (rc, signal) => resolve({ rc, signal, out, err }))
  })
}

it('records a top-level CLI ask as a host-attested human input on a schema-4 session', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-cli-origin-'))
  const workspace = path.join(root, 'workspace'),
    home = path.join(root, 'state')
  await fs.mkdir(workspace)
  const peer = await startLocalModels()
  try {
    const run = await cli(
      [
        'ask',
        '--workspace',
        workspace,
        '--session',
        'cli-origin',
        '--input-id',
        'ask-1',
        '--json',
        'Inspect the workspace.',
      ],
      {
        IH_NEO_HOME: home,
        IH_NEO_BASE_URL: peer.baseUrl,
        IH_NEO_PROTOCOL: 'chat',
        IH_NEO_MODEL: 'fixture',
        IH_NEO_API_KEY: 'synthetic',
      },
    )
    expect(run.rc, run.err).toBe(0)
    const ws = await localWorkspace(workspace, { home })
    try {
      const reader = await ws.location('cli-origin').read(true)
      await withResource(reader, (log) => {
        expect(log.header().schema).toBe(4)
        expect(findTextJournalInput(log, 'ask-1')).toMatchObject({
          status: 'completed',
          origin: { kind: 'human' },
        })
      })
    } finally {
      await ws.close()
    }
  } finally {
    await peer.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
