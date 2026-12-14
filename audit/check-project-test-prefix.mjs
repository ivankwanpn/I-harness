import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'
import { desktopReply } from './local-desktop-request.mjs'
const [destination, before, after, option] = process.argv.slice(2)
if (!destination || !before || !after)
  throw Error(
    'Usage: node audit/check-project-test-prefix.mjs QA_ROOT PREVIOUS_PORTABLE CURRENT_PORTABLE [--observe | --compare-enabled]',
  )
const q = await fs.mkdtemp(path.join(await fs.realpath(destination), 'test-prefix-')),
  run = promisify(execFile),
  report = {}
const story = Array.from(
  { length: 240 },
  (_, i) =>
    'Synthetic invoice ' + i + ' uses the confirmed local shipping calculation and a pinned test source.',
).join('\n')
for (const type of ['readonly', 'proposal-view', 'proposal-edit']) {
  report[type] = {}
  for (const protocol of ['chat', 'responses', 'messages', 'gemini', 'bedrock']) {
    const root = await fs.mkdtemp(path.join(q, type + '-' + protocol + '-')),
      workspace = path.join(root, 'books'),
      home = path.join(root, 'state'),
      cfg = path.join(root, 'empty-config'),
      seed = path.join(root, 'seed')
    await fs.mkdir(workspace)
    await fs.mkdir(cfg)
    const git = (...a) => run('git', a, { cwd: workspace, windowsHide: true })
    await git('init', '-q')
    await fs.writeFile(path.join(workspace, 'ledger.txt'), 'Synthetic invoice data\n')
    await git('add', '.')
    await git('-c', 'user.name=Fixture', '-c', 'user.email=local@invalid.test', 'commit', '-qm', 'Original')
    const requests = [],
      peer = await startLocalModels({
        bedrock: protocol === 'bedrock',
        handleTool(p) {
          requests.push({ body: p.body, bytes: p.bytes, sha: p.wireSha256 })
          return { text: 'The synthetic invoice records are available.' }
        },
      })
    const url = protocol === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
    assert.equal(new URL(url).hostname, '127.0.0.1')
    async function ask(product, first) {
      const env = {
        ...process.env,
        IH_NEO_HOME: home,
        IH_CONFIG_DIR: cfg,
        IH_NEO_PROTOCOL: protocol,
        IH_NEO_MODEL:
          protocol === 'bedrock'
            ? 'amazon.nova-lite-v1:0'
            : protocol === 'gemini'
              ? 'gemini-2.5-flash'
              : 'fixture',
        IH_NEO_BASE_URL: url,
        IH_NEO_API_KEY: 'local-only',
        AWS_REGION: 'us-east-1',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_ACCESS_KEY_ID: 'AKIDFIXTURE',
        AWS_SECRET_ACCESS_KEY: 'local-only',
        AWS_CONFIG_FILE: path.join(root, 'none'),
        AWS_SHARED_CREDENTIALS_FILE: path.join(root, 'no-keys'),
      }
      delete env.IH_NEO_VERIFY_NODE
      delete env.AWS_PROFILE
      delete env.AWS_SESSION_TOKEN
      await desktopReply({
        product,
        env,
        workspace,
        home,
        propose: type === 'proposal-edit' || (first && type === 'proposal-view'),
        compareAfterRestart: option === '--compare-enabled' && product === after,
        inputId: first ? 'seed' : 'continue',
        text: first ? story : 'Continue the same synthetic review.',
      })
    }
    try {
      await ask(before, true)
      await fs.cp(home, seed, { recursive: true, errorOnExist: true, force: false })
      await ask(before, false)
      const actual = await fs.realpath(home),
        parent = await fs.realpath(root)
      assert.equal(path.dirname(actual), parent)
      assert.equal(path.basename(actual), 'state')
      const past = path.join(parent, 'previous')
      assert.equal(
        await fs.lstat(past).catch((e) => {
          if (e.code === 'ENOENT') return null
          throw e
        }),
        null,
      )
      await fs.rename(actual, past)
      await fs.cp(seed, home, { recursive: true, errorOnExist: true, force: false })
      await ask(after, false)
    } finally {
      await peer.close()
    }
    assert.equal(requests.length, 3)
    const a = requests[1],
      b = requests[2]
    const changedFields = [...new Set([...Object.keys(a.body), ...Object.keys(b.body)])].filter(
      (k) => JSON.stringify(a.body[k]) !== JSON.stringify(b.body[k]),
    )
    assert.match(a.sha, /^[a-f0-9]{64}$/)
    assert.match(b.sha, /^[a-f0-9]{64}$/)
    const same = a.sha === b.sha && a.bytes === b.bytes && !changedFields.length
    report[type][protocol] = {
      same,
      changedFields,
      previousBytes: a.bytes,
      currentBytes: b.bytes,
      previousSha256: a.sha,
      currentSha256: b.sha,
    }
  }
}
await fs.writeFile(path.join(q, 'result.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
if (option !== '--observe')
  assert(
    Object.values(report).every((type) => Object.values(type).every((r) => r.same)),
    'A synthetic continuation prefix changed',
  )
