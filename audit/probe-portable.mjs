import assert from 'node:assert/strict'
import { PNG } from '../test/fixtures/images.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'
import { rendererAssets } from '../apps/desktop/scripts/build.mjs'

const exec = promisify(execFile),
  devRoot = fileURLToPath(new URL('../', import.meta.url))
const sha = (v) => createHash('sha256').update(v).digest('hex')
async function bytesOf(file) {
  const h = createHash('sha256')
  let bytes = 0
  for await (const part of createReadStream(file)) {
    bytes += part.length
    h.update(part)
  }
  return { bytes, sha256: h.digest('hex') }
}
async function verifiedPayload(root) {
  const receipt = JSON.parse(await readFile(path.join(root, 'portable-receipt.json'), 'utf8'))
  const expected = new Map(receipt.files.map((f) => [f.path, f]))
  assert.equal(expected.size, receipt.files.length)
  assert.equal(sha(JSON.stringify(receipt.files)), receipt.payloadSha256)
  const actual = []
  async function walk(directory) {
    for (const e of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, e.name),
        rel = path.relative(root, file).split(path.sep).join('/')
      if (rel === 'portable-receipt.json') continue
      assert.ok(!e.isSymbolicLink(), 'unexpected link ' + rel)
      if (e.isDirectory()) await walk(file)
      else {
        assert.ok(e.isFile() && expected.has(rel), 'unexpected file ' + rel)
        assert.deepEqual({ path: rel, ...(await bytesOf(file)) }, expected.get(rel))
        actual.push(rel)
      }
    }
  }
  await walk(root)
  assert.equal(actual.length, expected.size)
  for (const f of rendererAssets)
    assert.deepEqual(
      await bytesOf(path.join(devRoot, 'apps/desktop/build', f)),
      await bytesOf(path.join(root, 'resources/app/build', f)),
    )
  return receipt
}
async function start(mode, command, workspace, session, args, env) {
  const argv = [
    '--no-experimental-sqlite',
    mode.cli,
    command,
    '--workspace',
    workspace,
    '--session',
    session,
    ...args,
  ]
  const result = await exec(mode.node, argv, {
    cwd: env.IH_NEO_HOME,
    env: { ...env, NODE_PATH: '', NODE_OPTIONS: '', IH_NEO_RUNTIME: mode.runtime },
    windowsHide: true,
    timeout: 65000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

export async function probePortable(portableRoot) {
  if (
    !portableRoot ||
    !process.env.IH_AUDIT_GATEWAY ||
    !process.env.IH_NEO_QUALIFY_NODE ||
    !process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT
  )
    throw Error(
      'Select the built portable, IH_AUDIT_GATEWAY and IH_NEO_QUALIFY_NODE, then use scripts/test-env.mjs.',
    )
  const portable = await realpath(portableRoot),
    manifest = await verifiedPayload(portable)
  const top = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-parity-')),
    workspace = path.join(top, 'project with spaces')
  await mkdir(workspace)
  await mkdir(path.join(workspace, 'src'))
  await mkdir(path.join(workspace, 'test'))
  const mark = 'portable-' + randomBytes(10).toString('hex')
  const imagePath = path.join(top, 'capture.png')
  await writeFile(imagePath, Buffer.from(PNG, 'base64'))
  await writeFile(path.join(workspace, 'src', 'value.txt'), mark)
  const mentionedFile = 'src/稅 率.txt'
  const mention = 'Read @"' + mentionedFile + '".'
  await writeFile(path.join(workspace, mentionedFile), mark)
  await writeFile(path.join(workspace, 'src', 'math.mjs'), 'export const sum=(a,b)=>a-b\n')
  await writeFile(
    path.join(workspace, 'test', 'math.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {sum} from '../src/math.mjs';test('sum',()=>assert.equal(sum(2,3),5))\n",
  )
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Parity',
        '-c',
        'user.email=parity@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: workspace, windowsHide: true, encoding: 'utf8' },
    ).trim()
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'Source parity fixture')
  const base = git('rev-parse', 'HEAD')
  await writeFile(path.join(workspace, 'src', 'math.mjs'), 'uncommitted original workspace\n')
  const dirty = git('status', '--porcelain'),
    indexSha = (await bytesOf(path.join(workspace, '.git', 'index'))).sha256
  const modes = [
    {
      name: 'dev',
      node: process.execPath,
      cli: path.join(devRoot, 'apps/cli/src/cli.mjs'),
      runtime: process.env.IH_AUDIT_GATEWAY,
    },
    {
      name: 'portable',
      node: path.join(portable, 'resources/node/node.exe'),
      cli: path.join(portable, 'resources/app/cli.mjs'),
      runtime: path.join(top, 'absent ambient gateway'),
    },
  ]
  const protocols = []
  for (const protocol of ['chat', 'responses', 'messages']) {
    let observed, peerFailure
    const peer = await startLocalModels({
      onError(error) {
        peerFailure = error
      },
      async handleTool({ body, bytes, offered, wireSha256, result }) {
        observed.packets.push(bytes)
        observed.bodies.push(wireSha256)
        if (observed.inspectImage) {
          const parts = (body.messages ?? body.input).flatMap((m) =>
            Array.isArray(m.content) ? m.content : [],
          )
          const actual = parts.find((p) => ['input_image', 'image_url', 'image'].includes(p.type))
          const encoded =
            actual?.type === 'image'
              ? actual.source.data
              : (actual?.image_url?.url ?? actual?.image_url)?.split(',')[1]
          assert.equal(encoded, PNG)
          return { text: 'Original image received.' }
        }
        if (!result) {
          if (observed.sourceSearch) {
            assert.ok(offered.includes('search_text'))
            return { tool: 'search_text', id: 'symbol', args: { pattern: 'sum', glob: '**/*.mjs' } }
          }
          if (JSON.stringify(body).includes(mentionedFile)) {
            assert.ok(offered.includes('find_files'))
            assert.ok(!JSON.stringify(body).includes(mark))
            return { tool: 'find_files', id: 'discovery', args: { query: '稅 率' } }
          }
          return { tool: 'read_file', id: 'original-file', args: { path: 'src/value.txt' } }
        }
        if (result.id === 'discovery') {
          const found = JSON.parse(result.content)
          assert.equal(found.source, 'workspace')
          assert.deepEqual(found.items, [{ path: mentionedFile, kind: 'file' }])
          return { tool: 'read_file', id: 'mentioned-file', args: { path: found.items[0].path } }
        }
        if (result.id === 'symbol') {
          const page = JSON.parse(result.content)
          assert.equal(page.source, observed.sourceSearch)
          const names = page.matches.map((m) => [m.path, m.line])
          if (page.source === 'proposal') {
            assert.equal(page.revision, base)
            assert.deepEqual(names, [
              ['src/math.mjs', 1],
              ['test/math.test.mjs', 1],
            ])
          } else {
            // The fixture replaced the working definition after committing it. Only the caller remains here.
            assert.deepEqual(names, [['test/math.test.mjs', 1]])
          }
          const hit = page.matches[0]
          return {
            tool: 'read_file',
            id: 'symbol-read',
            args: {
              path: hit.path,
              version: hit.version,
              offset: hit.offset,
              ...(page.revision && { revision: page.revision }),
            },
          }
        }
        const read = JSON.parse(result.content)
        if (result.id === 'symbol-read') {
          if (observed.sourceSearch === 'proposal') assert.equal(read.content, 'sum=(a,b)=>a-b\n')
          else
            assert.equal(
              read.content,
              "sum} from '../src/math.mjs';test('sum',()=>assert.equal(sum(2,3),5))\n",
            )
          return { text: 'Verified ' + observed.sourceSearch + ' source.' }
        }
        assert.equal(read.content, mark)
        return { text: 'Read ' + read.content }
      },
    })
    try {
      const named = protocol === 'responses'
      const config = path.join(top, 'config-' + protocol)
      await mkdir(config)
      const settings = JSON.stringify({
        llm: {
          providers: {
            selected: {
              protocol: 'openai-responses',
              baseURL: peer.baseUrl,
              apiKeyEnv: 'NEO_PARITY_KEY',
              models: [{ id: 'fixture', contextWindow: 32000, inputModalities: ['text', 'image'] }],
            },
          },
          defaultModel: { provider: 'selected', model: 'fixture' },
        },
      })
      const credentials = JSON.stringify({ refs: { NEO_PARITY_KEY: 'local-only-fixture' } })
      if (named) {
        await writeFile(path.join(config, 'settings.json'), settings)
        await writeFile(path.join(config, 'credentials.json'), credentials)
      }
      const samples = [],
        mentionSamples = [],
        sourceSamples = [],
        imageSamples = []
      for (const mode of modes) {
        const home = path.join(top, mode.name + '-' + protocol)
        await mkdir(home)
        const env = {
          ...process.env,
          IH_NEO_HOME: home,
          IH_CONFIG_DIR: config,
          IH_NEO_MODEL: named ? '' : 'fixture',
          IH_NEO_BASE_URL: named ? 'http://127.0.0.1:1' : peer.baseUrl,
          IH_NEO_PROTOCOL: protocol,
          IH_NEO_API_KEY: 'fixture',
        }
        observed = { packets: [], bodies: [] }
        const args = [
          '--input-id',
          'one',
          '--stream-json',
          ...(named ? ['--ih-profile', 'selected', '--model', 'fixture'] : []),
          'Read the selected file.',
        ]
        const live = await start(mode, 'ask', workspace, 's', args, env)
        const final = live.at(-1)
        assert.equal(final.input.answer, 'Read ' + mark)
        assert.deepEqual(
          live.filter((e) => e.type === 'model/size').map((e) => e.measurement.bodyBytes),
          observed.packets,
        )
        const [{ events }] = await start(mode, 'history', workspace, 's', ['--events', '--json'], env)
        assert.deepEqual(
          events.map((e) => e.fact.type),
          ['input/admitted', 'turn/start', 'tool/request', 'tool/result', 'turn/end'],
        )
        const duplicate = await start(mode, 'ask', workspace, 's', args, {
          ...env,
          IH_CONFIG_DIR: path.join(top, 'missing-profile'),
          IH_NEO_MODEL: '',
          IH_NEO_BASE_URL: '',
        })
        assert.deepEqual(duplicate, [final])
        assert.equal(observed.packets.length, 2)
        samples.push({
          ...observed,
          history: sha(JSON.stringify(events)),
          answerSha256: sha(final.input.answer),
        })
        observed = { packets: [], bodies: [] }
        const mentioned = await start(mode, 'ask', workspace, 'mention', [...args.slice(0, -1), mention], env)
        assert.equal(mentioned.at(-1).input.answer, 'Read ' + mark)
        assert.equal(observed.packets.length, 3)
        assert.deepEqual(
          mentioned.filter((e) => e.type === 'model/size').map((e) => e.measurement.bodyBytes),
          observed.packets,
        )
        const [{ events: history }] = await start(
          mode,
          'history',
          workspace,
          'mention',
          ['--events', '--json'],
          env,
        )
        assert.equal(history[0].fact.text, mention)
        assert.deepEqual(
          history
            .filter((e) => e.fact.type === 'tool/request')
            .flatMap((e) => e.fact.calls.map((c) => c.name)),
          ['find_files', 'read_file'],
        )
        mentionSamples.push({
          packetBytes: observed.packets,
          wireSha256: observed.bodies,
          historySha256: sha(JSON.stringify(history)),
        })
        const sources = {}
        for (const source of ['workspace', 'proposal']) {
          observed = { packets: [], bodies: [], sourceSearch: source }
          const session = 'symbol-' + source
          const options = [
            ...args.slice(0, -1),
            ...(source === 'proposal' ? ['--propose'] : []),
            'Find the sum definition and its callers.',
          ]
          const search = await start(mode, 'ask', workspace, session, options, env)
          assert.equal(search.at(-1).input.answer, 'Verified ' + source + ' source.')
          assert.equal(observed.packets.length, 3)
          assert.deepEqual(
            search.filter((e) => e.type === 'model/size').map((e) => e.measurement.bodyBytes),
            observed.packets,
          )
          const [{ events: sourceEvents }] = await start(
            mode,
            'history',
            workspace,
            session,
            ['--events', '--json'],
            env,
          )
          assert.deepEqual(
            sourceEvents
              .filter((e) => e.fact.type === 'tool/request')
              .flatMap((e) => e.fact.calls.map((c) => c.name)),
            ['search_text', 'read_file'],
          )
          sources[source] = { wireSha256: observed.bodies, historySha256: sha(JSON.stringify(sourceEvents)) }
        }
        sourceSamples.push(sources)
        observed = { packets: [], bodies: [], inspectImage: true }
        const attached = await start(
          mode,
          'ask',
          workspace,
          'picture',
          [...args.slice(0, -1), '--image', imagePath, 'Inspect the image.'],
          { ...env, IH_NEO_IMAGE_INPUT: '1' },
        )
        const receipt = attached.at(-1).input
        assert.equal(receipt.answer, 'Original image received.')
        assert.equal(receipt.images[0].sha256, sha(Buffer.from(PNG, 'base64')))
        assert.equal(observed.packets.length, 1)
        const [{ events: imageEvents }] = await start(
          mode,
          'history',
          workspace,
          'picture',
          ['--events', '--json'],
          env,
        )
        assert.deepEqual(imageEvents[0].fact.images, receipt.images)
        assert.ok(!JSON.stringify(imageEvents).includes(PNG))
        imageSamples.push({
          imageSha256: receipt.images[0].sha256,
          wireSha256: observed.bodies[0],
          bodyBytes: observed.packets[0],
          historySha256: sha(JSON.stringify(imageEvents)),
        })
      }
      assert.deepEqual(samples[0], samples[1])
      assert.deepEqual(mentionSamples[0], mentionSamples[1])
      assert.deepEqual(sourceSamples[0], sourceSamples[1])
      assert.deepEqual(imageSamples[0], imageSamples[1])
      if (named) {
        assert.equal(await readFile(path.join(config, 'settings.json'), 'utf8'), settings)
        assert.equal(await readFile(path.join(config, 'credentials.json'), 'utf8'), credentials)
      }
      protocols.push({
        protocol,
        namedProfile: named,
        packetBytes: samples[0].packets,
        wireSha256: samples[0].bodies,
        canonicalHistorySha256: samples[0].history,
        offlineRepeat: true,
        fileMention: mentionSamples[0],
        sourceSearch: sourceSamples[0],
        image: imageSamples[0],
      })
    } catch (cause) {
      throw peerFailure ?? cause
    } finally {
      await peer.close()
    }
  }
  const verification = []
  const peer = await startLocalModels({
    async handleTool({ result, offered }) {
      assert.ok(offered.includes('verify_tests'))
      if (!result) return { tool: 'read_file', id: 'read', args: { path: 'src/math.mjs' } }
      const value = JSON.parse(result.content)
      if (result.id === 'read')
        return {
          tool: 'edit_file',
          id: 'edit',
          args: {
            path: 'src/math.mjs',
            revision: value.revision,
            version: value.version,
            oldText: 'a-b',
            newText: 'a+b',
          },
        }
      if (result.id === 'edit')
        return { tool: 'verify_tests', id: 'verify', args: { revision: value.revision } }
      assert.equal(value.verdict, 'passed')
      assert.equal(value.summary.registered.passed, 1)
      verification.push(value)
      return { text: 'The selected commit passed one registered test.' }
    },
  })
  try {
    for (const mode of modes) {
      const home = path.join(top, mode.name + '-coding')
      await mkdir(home)
      const env = {
        ...process.env,
        IH_NEO_HOME: home,
        IH_NEO_MODEL: 'fixture',
        IH_NEO_BASE_URL: peer.baseUrl,
        IH_NEO_PROTOCOL: 'responses',
        IH_NEO_API_KEY: 'fixture',
      }
      const answer = (
        await start(
          mode,
          'ask',
          workspace,
          'repair',
          [
            '--input-id',
            'change',
            '--json',
            '--propose',
            '--verify-node',
            process.env.IH_NEO_QUALIFY_NODE,
            'Correct sum and verify it.',
          ],
          env,
        )
      ).at(-1)
      assert.equal(answer.input.status, 'completed')
      assert.equal(answer.proposal.revision, verification.at(-1).revision)
      const [diff] = await start(mode, 'diff', workspace, 'repair', ['--json'], env)
      assert.match(diff.diff, /a\+b/)
      assert.equal(diff.revision, answer.proposal.revision)
    }
  } finally {
    await peer.close()
  }
  assert.equal(verification.length, 2)
  assert.equal(
    git('rev-parse', verification[0].revision + '^{tree}'),
    git('rev-parse', verification[1].revision + '^{tree}'),
  )
  assert.equal(verification[0].streams.stdout.sha256, verification[1].streams.stdout.sha256)
  assert.equal(git('rev-parse', 'HEAD'), base)
  assert.equal(git('status', '--porcelain'), dirty)
  assert.equal((await bytesOf(path.join(workspace, '.git', 'index'))).sha256, indexSha)
  return {
    source: manifest.source,
    payloadSha256: manifest.payloadSha256,
    payloadFiles: manifest.files.length,
    payloadBytes: manifest.bytes,
    runtimePackages: manifest.dependencies.length,
    runtimeBytes: manifest.runtimeBytes,
    rendererFilesIdentical: rendererAssets.length,
    node: manifest.node.version,
    electron: manifest.electron,
    protocols,
    coding: {
      sameGitTree: git('rev-parse', verification[0].revision + '^{tree}'),
      sameStdoutSha256: verification[0].streams.stdout.sha256,
      tests: verification.map((v) => ({
        revision: v.revision,
        passed: v.summary.registered.passed,
        treeDrained: v.treeDrained,
        exitCode: v.exitCode,
      })),
      workingTreeAndIndexPreserved: true,
    },
    ambientPortableRuntime: 'missing path',
    nativeRequestsPerRead: 2,
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await probePortable(process.env.IH_NEO_AUDIT_PORTABLE)))
