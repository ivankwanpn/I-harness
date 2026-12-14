// Compare the synthetic read-only first request without sending anything to a real provider.
import fs from 'node:fs/promises'
import path from 'node:path'
import { hash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { startLocalModels } from './local-model-server.mjs'
const [output, previous, current] = process.argv.slice(2)
if (!output || !previous || !current)
  throw Error('Usage: node audit/check-readonly-test-prefix.mjs QA_DIR OLD_PORTABLE NEW_PORTABLE')
const root = await fs.mkdtemp(path.join(path.resolve(output), 'wire-readonly-')),
  exec = promisify(execFile)
const report = {}
for (const proto of ['chat', 'responses', 'messages', 'gemini', 'bedrock']) {
  const dir = path.join(root, proto),
    project = path.join(dir, 'books'),
    home = path.join(dir, 'home'),
    config = path.join(dir, 'config'),
    raw = []
  await fs.mkdir(project, { recursive: true })
  await fs.mkdir(config)
  const peer = await startLocalModels({
    bedrock: proto === 'bedrock',
    handleTool({ body, bytes }) {
      raw.push({ body, bytes })
      return { text: 'Four.' }
    },
  })
  const endpoint = proto === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
  assert.equal(new URL(endpoint).hostname, '127.0.0.1')
  try {
    for (const [i, bundle] of [previous, current].entries()) {
      await fs.mkdir(home)
      const model =
        proto === 'bedrock' ? 'amazon.nova-lite-v1:0' : proto === 'gemini' ? 'gemini-2.5-flash' : 'fixture'
      const env = {
        ...process.env,
        IH_CONFIG_DIR: config,
        IH_NEO_HOME: home,
        IH_NEO_PROTOCOL: proto,
        IH_NEO_MODEL: model,
        IH_NEO_BASE_URL: endpoint,
        IH_NEO_API_KEY: 'local-only',
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'AKIDFIXTURE',
        AWS_SECRET_ACCESS_KEY: 'local-only',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_CONFIG_FILE: path.join(dir, 'none'),
        AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'no-keys'),
      }
      delete env.AWS_PROFILE
      delete env.AWS_SESSION_TOKEN
      delete env.IH_NEO_VERIFY_NODE
      await exec(
        path.join(bundle, 'resources/node/node.exe'),
        [
          path.join(bundle, 'resources/app/cli.mjs'),
          'ask',
          '--json',
          '--workspace',
          project,
          '--session',
          'book',
          '--input-id',
          'one',
          'What is two plus two?',
        ],
        { env, windowsHide: true, maxBuffer: 3e6 },
      )
      if (i === 0) {
        const verified = await fs.realpath(home),
          parent = await fs.realpath(dir)
        assert.equal(path.dirname(verified), parent)
        assert.equal(path.basename(verified), 'home')
        const dest = path.join(parent, 'previous-home')
        assert.equal(
          await fs.lstat(dest).catch((e) => {
            if (e.code === 'ENOENT') return null
            throw e
          }),
          null,
        )
        await fs.rename(verified, dest)
      }
    }
  } finally {
    await peer.close()
  }
  assert.equal(raw.length, 2)
  const data = raw.map((r) => JSON.stringify(r.body))
  assert.equal(data[0], data[1], proto + ' read-only request changed')
  assert.equal(raw[0].bytes, raw[1].bytes)
  assert.ok(!data[1].includes('start_project_tests'))
  report[proto] = {
    identicalRequestBody: true,
    bytes: raw[1].bytes,
    digest: hash('sha256', data[1]),
    newTestToolPresent: false,
  }
}
await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
