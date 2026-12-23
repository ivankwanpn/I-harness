// Windows PowerShell, from the Neo checkout (run each target separately):
// node audit/check-retired-plan-ui.mjs --runtime 'C:/Program Files/I-harness Desktop/resources/gateway'
// node audit/check-retired-plan-ui.mjs --portable 'C:/path/to/unpacked-portable'
// Optional --out selects the parent for a fresh evidence folder (default: Windows temp).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'

const run = promisify(execFile)
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    runtime: { type: 'string' },
    portable: { type: 'string' },
    help: { type: 'boolean' },
  },
})
const usage =
  'node audit/check-retired-plan-ui.mjs (--runtime DEV_GATEWAY | --portable UNPACKED_FOLDER) [--out QA_PARENT]'
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.equal(process.platform, 'win32', 'Use Windows for the native renderer acceptance run')
assert.ok(Boolean(values.runtime) !== Boolean(values.portable), usage)

const mode = values.portable ? 'portable' : 'dev'
const portable = values.portable && (await fs.realpath(values.portable))
const runtime = values.runtime && (await fs.realpath(values.runtime))
async function resolvedOutput(dir) {
  try {
    return await fs.realpath(dir)
  } catch (error) {
    if (error.code !== 'ENOENT' || dir === path.dirname(dir)) throw error
    return path.join(await resolvedOutput(path.dirname(dir)), path.basename(dir))
  }
}
const parent = await resolvedOutput(path.resolve(values.out ?? os.tmpdir()))
const relative = path.relative(portable || runtime, parent)
assert.ok(
  relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
  'Place --out outside the input artifact',
)
await fs.mkdir(parent, { recursive: true })
const folder = await fs.mkdtemp(path.join(parent, 'neo-retired-plan-' + mode + '-'))
console.error('QA ' + folder)

const workspace = path.join(folder, 'workspace')
const config = path.join(folder, 'config')
const profile = path.join(folder, 'profile')
const temp = path.join(folder, 'temp')
const user = path.join(folder, 'user')
const roaming = path.join(user, 'roaming')
const local = path.join(user, 'local')
const fixture = {
  workspace,
  sessionId: 'retired-plan-qa',
  provider: 'native-qa',
  model: 'fixture',
  planPrompt: '幫我規劃整理月結筆記的步驟。',
  planAnswer: '本機規劃驗收：先列出資料，再核對差異，最後整理筆記。',
  todoPrompt: '請核對這個會話的待辦工具，加入核對月結筆記的待辦。',
  todoAnswer: '已加入核對月結筆記的待辦。',
  item: '核對月結筆記',
  goal: '儲存這個月結驗收目標。',
}
const writeJson = (file, value) =>
  fs.writeFile(path.join(folder, file), JSON.stringify(value, null, 2) + '\n')

// Inherit Windows execution paths only. The child receives a private home and a single synthetic model route.
const env = Object.fromEntries(
  ['PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramData']
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]),
)
Object.assign(env, {
  TEMP: temp,
  TMP: temp,
  USERPROFILE: user,
  APPDATA: roaming,
  LOCALAPPDATA: local,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(user, 'gitconfig'),
  GIT_OPTIONAL_LOCKS: '0',
  IH_NEO_HOME: path.join(folder, 'state'),
  IH_NEO_DESKTOP_HOME: profile,
  IH_CONFIG_DIR: config,
  IH_NEO_TEST_CACHE_DIR: path.join(folder, 'cache'),
  IH_NEO_NODE: process.execPath,
  IH_NEO_QA_FOLDER: folder,
  IH_NEO_QA_MODE: mode,
  ...(runtime && { IH_NEO_RUNTIME: runtime }),
})

let peer
const calls = []
const peerErrors = []
try {
  await Promise.all(
    [workspace, config, profile, temp, roaming, local].map((dir) => fs.mkdir(dir, { recursive: true })),
  )
  await fs.writeFile(path.join(workspace, 'README.md'), '# Synthetic monthly notes\n')
  await writeJson('fixture.json', fixture)

  peer = await startLocalModels({
    onError: (error) => peerErrors.push(error.message),
    handleTool({ protocol, body, offered, result }) {
      const content = body.messages?.findLast((message) => message.role === 'user')?.content
      const prompt = Array.isArray(content) ? content.map((part) => part.text ?? '').join('') : content
      const step = prompt === fixture.planPrompt ? 'plain-message' : (result?.id ?? 'find-todos')
      calls.push({ protocol, model: body.model, prompt, step, offered })
      assert.equal(protocol, 'chat')
      assert.equal(body.model, fixture.model)
      if (prompt === fixture.planPrompt && !result) return { text: fixture.planAnswer }
      assert.equal(
        prompt,
        fixture.todoPrompt,
        'Only the two synthetic composer messages may invoke the model',
      )
      if (!result) {
        assert.ok(offered.includes('tool_search'))
        return { tool: 'tool_search', id: 'discover-todos', args: { names: ['read_todos'] } }
      }
      if (result.id === 'discover-todos') {
        // Current writable chats use the whole-list tool. An old discovery
        // request must not reintroduce the legacy task catalog.
        assert.equal(JSON.parse(result.content).total, 0)
        assert.ok(!offered.includes('read_todos') && offered.includes('todo_write'))
        return { tool: 'todo_write', id: 'qa-write-todos', args: { todos: [{content:fixture.item, status:'pending'}] } }
      }
      assert.equal(result.id, 'qa-write-todos')
      assert.equal(result.content, 'Updated todo list: 1 pending, 0 in progress, 0 completed.')
      return { text: fixture.todoAnswer }
    },
  })
  await writeJson('config/settings.json', {
    llm: {
      providers: {
        [fixture.provider]: {
          displayName: 'Offline QA',
          protocol: 'openai-completions',
          baseURL: peer.baseUrl + '/v1',
          apiKeyEnv: 'QA_TOKEN',
          models: [{ id: fixture.model, contextWindow: 32000 }],
        },
      },
      defaultProvider: fixture.provider,
      defaultModel: fixture.model,
    },
  })
  await writeJson('config/credentials.json', { refs: { QA_TOKEN: 'synthetic' } })

  const driver = fileURLToPath(new URL('./workbench-ui/retired-plan-native.cjs', import.meta.url))
  let executable, entry, main
  if (portable) {
    const copy = path.join(folder, 'portable')
    await fs.access(path.join(portable, 'I-Harness.exe'))
    await fs.cp(portable, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      async filter(from) {
        assert.ok(!(await fs.lstat(from)).isSymbolicLink(), 'Linked Portable entry: ' + from)
        return true
      },
    })
    const app = path.join(copy, 'resources/app')
    const manifest = path.join(app, 'package.json')
    const pkg = JSON.parse(await fs.readFile(manifest, 'utf8'))
    assert.equal(pkg.main, 'src/main.cjs')
    await fs.copyFile(driver, path.join(app, 'retired-plan-native.cjs'))
    await fs.writeFile(manifest, JSON.stringify({ ...pkg, main: 'retired-plan-native.cjs' }))
    executable = path.join(copy, 'I-Harness.exe')
    entry = []
    main = path.join(app, pkg.main)
  } else {
    const app = fileURLToPath(new URL('../apps/desktop/', import.meta.url))
    const { buildDesktop } = await import(pathToFileURL(path.join(app, 'scripts/build.mjs')))
    await buildDesktop()
    executable = createRequire(path.join(app, 'package.json'))('electron')
    entry = [driver]
    main = path.join(app, 'src/main.cjs')
  }
  env.IH_NEO_QA_MAIN = main
  const args = [
    ...entry,
    '--workspace',
    workspace,
    '--session',
    fixture.sessionId,
    '--ih-profile',
    fixture.provider,
    '--model',
    fixture.model,
  ]
  await writeJson('launch.json', { executable, args, main, workspace, profile, modelEndpoint: peer.baseUrl })

  const result = await run(executable, args, {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 4e6,
  }).catch((error) => error)
  await Promise.all([
    fs.writeFile(path.join(folder, 'electron.stdout.log'), result.stdout ?? ''),
    fs.writeFile(path.join(folder, 'electron.stderr.log'), result.stderr ?? ''),
    writeJson('loopback.json', { calls, errors: peerErrors }),
  ])
  const failure = await fs.readFile(path.join(folder, 'error.txt'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  assert.ok(!failure, failure)
  if (result instanceof Error) throw result
  const report = await fs.readFile(path.join(folder, 'renderer.json'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
    throw Error('Electron exited without a renderer report. See ' + path.join(folder, 'electron.stderr.log'))
  })
  const renderer = JSON.parse(report)
  assert.deepEqual(peerErrors, [])
  assert.deepEqual(
    calls.map((call) => call.step),
    ['plain-message', 'find-todos', 'discover-todos', 'qa-write-todos'],
  )
  assert.deepEqual(renderer.failures, [], 'Retired Plan Mode still has a renderer entry point')
  const proof = { ...renderer, mode, folder, loopbackModelRequests: calls.length }
  await writeJson('verified.json', proof)
  console.log(JSON.stringify(proof))
} catch (error) {
  await fs.writeFile(path.join(folder, 'runner-error.txt'), String(error.stack) + '\n')
  throw error
} finally {
  await peer?.close()
}
