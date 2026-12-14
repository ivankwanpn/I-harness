// Runs independent CLI processes against a loopback-only synthetic provider. No installed profile is used.
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { startLocalModels } from './local-model-server.mjs'
const parent = await fs.realpath(process.argv[2]),
  root = await fs.mkdtemp(path.join(parent, 'cold-cli-'))
const cli = fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url)),
  work = path.join(root, 'workspace'),
  home = path.join(root, 'home'),
  cfg = path.join(root, 'config')
for (const dir of [work, home, cfg]) await fs.mkdir(dir)
const launch = promisify(execFile)
let sent = 0
const bodies = []
const server = await startLocalModels({
  usage: () =>
    ++sent === 4
      ? {}
      : {
          prompt_tokens: 160,
          prompt_tokens_details: { cached_tokens: sent === 3 ? 96 : 0 },
          completion_tokens: 6,
        },
  // Keep the provider active while a cold Windows protection helper loads. The meter suite
  // separately covers a provider that finishes before the optional comparison deadline.
  handleTool: async ({ bytes, wireSha256 }) => {
    await new Promise((r) => setTimeout(r, 900))
    bodies.push({ bytes, wireSha256 })
    return { text: 'Reviewed the synthetic ledger.' }
  },
})
assert.equal(new URL(server.baseUrl).hostname, '127.0.0.1')
const env = {
  ...process.env,
  IH_NEO_HOME: home,
  IH_CONFIG_DIR: cfg,
  IH_NEO_RUNTIME: process.env.IH_AUDIT_GATEWAY,
  IH_NEO_MODEL: 'book',
  IH_NEO_PROTOCOL: 'chat',
  IH_NEO_BASE_URL: server.baseUrl,
  IH_NEO_API_KEY: 'loopback-only',
}
const run = async (args, extra = {}) => {
  const { stdout } = await launch(process.execPath, [cli, ...args, '--workspace', work, '--json'], {
    env: { ...env, ...extra },
    windowsHide: true,
    timeout: 45000,
    maxBuffer: 2e6,
  })
  return JSON.parse(stdout)
}
const preference = (a) => run(['usage-cache', a])
const send = (id, text, extra) => run(['ask', '--session', 'book', '--input-id', id, text], extra)
const receipts = () => run(['usage', '--session', 'book', '--requests'])
const privateRoot = path.join(home, 'input-comparisons')
async function files(dir) {
  const list = []
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name)
    if (e.isDirectory()) list.push(...(await files(file)))
    else list.push(file)
  }
  return list
}
const witnessText = 'CONTROL-LEDGER-PRIVATE-5f0a'
try {
  assert.equal((await preference('status')).enabled, false)
  const first = await send('before-opt-in', witnessText)
  assert.equal((await receipts()).rows[0].inputComparison.checkpoint, undefined)
  assert.equal(
    await fs.stat(privateRoot).then(
      () => true,
      () => false,
    ),
    false,
  )
  await preference('enable')
  await send('first', 'Keep the existing quantities.')
  let latest = (await receipts()).rows[0]
  assert.equal(latest.inputComparison.checkpoint.state, 'first', JSON.stringify(latest))
  await send('second', 'Explain one subtotal.')
  const second = (await receipts()).rows[0]
  assert.equal(second.inputComparison.checkpoint.state, 'restored', JSON.stringify(second))
  assert.equal(second.inputComparison.previous.inputId, 'first')
  assert.equal(second.inputComparison.instructionsChanged, false)
  assert.equal(second.inputComparison.toolsChanged, false)
  assert.equal(second.cacheEvidence.local.prefix, 'append')
  assert.equal(second.cacheEvidence.provider.cacheRead, 96)
  await send('third', 'Read the evidence.', { IH_NEO_MODEL: 'alternate-book' })
  const third = (await receipts()).rows[0]
  assert.equal(third.inputComparison.checkpoint.state, 'restored')
  assert.equal(third.inputComparison.route, 'changed')
  assert.equal(third.cacheEvidence.local.prefix, 'append')
  assert.deepEqual(third.cacheEvidence.local.changed, ['route'])
  assert.equal(third.cacheEvidence.provider.cacheRead, null)
  const privateFiles = (await files(privateRoot)).filter((f) => /[\\/]private[\\/]/.test(f))
  assert.equal(privateFiles.filter((f) => /[\\/]s-[a-f0-9]{64}\.bin$/i.test(f)).length, 1)
  for (const f of privateFiles) {
    const b = await fs.readFile(f)
    for (const phrase of [
      witnessText,
      'Only describe the synthetic ledger dimensions.',
      '"messages"',
      '"digests"',
    ])
      assert.equal(b.includes(Buffer.from(phrase)), false)
  }
  const before = await receipts()
  await preference('clear')
  assert.deepEqual(await receipts(), before)
  await send('after-clear', 'Show the last line.')
  const after = (await receipts()).rows[0]
  assert.equal(after.inputComparison.checkpoint.state, 'first')
  assert.equal(after.cacheEvidence.provider.status, 'no-hit')
  const disabled = await preference('disable')
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.cleanupPending, undefined)
  const left = (await files(privateRoot)).filter((f) => /[\\/]private[\\/]/.test(f))
  assert.equal(left.length, 0)
  const copy = await receipts()
  await send('after-disable', 'Continue the same analysis.')
  assert.equal((await receipts()).rows[0].inputComparison.checkpoint, undefined)
  assert.equal(copy.totalRequests, 5)
  assert.equal((await receipts()).totalRequests, 6)
  assert.equal(sent, 6)
  assert.equal(bodies.length, sent)
  const report = {
    requests: sent,
    readsAddRequests: false,
    retainedSlots: 1,
    erasedPrivateFiles: true,
    ordinaryInput: !!first,
    prior: second.inputComparison.previous,
    restored: second.cacheEvidence,
    changedModel: third.cacheEvidence,
    afterClear: after.cacheEvidence,
    disabled,
    root,
  }
  await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally {
  await server.close()
}
