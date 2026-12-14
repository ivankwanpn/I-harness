// Windows: node audit/check-rename-retrieval-ui.mjs --out QA_PARENT --runtime INSTALLED_GATEWAY
// Windows: node audit/check-rename-retrieval-ui.mjs --out QA_PARENT --portable PORTABLE_FOLDER
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const run = promisify(execFile)
const repo = fileURLToPath(new URL('../', import.meta.url))
const driver = path.join(repo, 'audit/workbench-ui/rename-retrieval-native.cjs')
const { values } = parseArgs({
  options: { out: { type: 'string' }, runtime: { type: 'string' }, portable: { type: 'string' } },
})
assert.equal(process.platform, 'win32', 'Use Windows for the native acceptance run')
assert.ok(!(values.runtime && values.portable), 'Use --runtime for Dev or --portable for Portable')
const mode = values.portable ? 'portable' : 'dev'
const portable = values.portable && (await fs.realpath(values.portable))
const runtime =
  !portable &&
  (await fs.realpath(
    values.runtime ??
      path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'I-harness Desktop/resources/gateway'),
  ))
async function outputPath(dir) {
  try {
    return await fs.realpath(dir)
  } catch (error) {
    if (error.code !== 'ENOENT' || dir === path.dirname(dir)) throw error
    return path.join(await outputPath(path.dirname(dir)), path.basename(dir))
  }
}
const parent = await outputPath(path.resolve(values.out ?? os.tmpdir()))
if (portable) {
  const rel = path.relative(portable, parent)
  assert.ok(
    rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),
    'Place --out outside the input Portable folder',
  )
}
await fs.mkdir(parent, { recursive: true })
const folder = await fs.mkdtemp(path.join(parent, 'neo-rename-' + mode + '-'))
console.error('QA ' + folder)
const workspace = path.join(folder, 'workspace')
const config = path.join(folder, 'config')
const temp = path.join(folder, 'temp')
const profile = path.join(folder, 'profile')
const local = path.join(folder, 'user')
await Promise.all(
  [workspace, config, temp, local, path.join(local, 'roaming'), path.join(local, 'local')].map((dir) =>
    fs.mkdir(dir, { recursive: true }),
  ),
)
// Inherit Windows execution paths without picking up model tokens, Git overrides or app routes.
const env = Object.fromEntries(
  ['PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramData']
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]),
)
Object.assign(env, {
  TEMP: temp,
  TMP: temp,
  USERPROFILE: local,
  APPDATA: path.join(local, 'roaming'),
  LOCALAPPDATA: path.join(local, 'local'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(local, 'gitconfig'),
  GIT_OPTIONAL_LOCKS: '0',
  IH_NEO_HOME: path.join(folder, 'state'),
  IH_NEO_DESKTOP_HOME: profile,
  IH_CONFIG_DIR: config,
  IH_NEO_TEST_CACHE_DIR: path.join(folder, 'cache'),
  IH_NEO_NODE: process.execPath,
  IH_NEO_QA_FOLDER: folder,
  IH_NEO_QA_MODE: mode,
})
if (runtime) env.IH_NEO_RUNTIME = runtime

let modelRequests = 0
const server = http.createServer((_req, res) => {
  modelRequests++
  res.writeHead(503).end('The native audit must run without a model request.')
})
try {
  const git = (...args) => run('git', args, { cwd: workspace, env, windowsHide: true })
  const oldName = 'invoiceSubtotal'
  const newName = 'invoiceNetAmount'
  const declaration = 'src/invoice.ts'
  const consumer = 'src/report.ts'
  const live = 'live-note.txt'
  const liveBefore = 'live revision one\n'
  const liveAfter = 'live revision two from atomic save\n'
  const original = {
    [declaration]:
      '// Café ledger fixture\nexport function invoiceSubtotal(amount: number) {\n  return amount * 2\n}\n',
    [consumer]:
      "import { invoiceSubtotal } from './invoice'\nexport const ledgerTotal = invoiceSubtotal(21)\n",
    'compatibility-notes.txt': 'A downstream still imports invoiceSubtotal.\n',
    [live]: liveBefore,
    'tsconfig.json':
      JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ['src/*.ts'] }) + '\n',
    'staged-note.txt': 'committed fixture\n',
  }
  await fs.mkdir(path.join(workspace, 'src'))
  for (const [file, content] of Object.entries(original))
    await fs.writeFile(path.join(workspace, file), content)
  await git('init', '-q', '--initial-branch=qa', '--object-format=sha1')
  await git('config', 'core.autocrlf', 'false')
  await git('add', '.')
  await run(
    'git',
    [
      '-c',
      'user.name=Neo QA',
      '-c',
      'user.email=qa@invalid.test',
      'commit',
      '-qm',
      'Native rename and retrieval fixture',
    ],
    {
      cwd: workspace,
      windowsHide: true,
      env: { ...env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
    },
  )
  const base = (await git('rev-parse', 'HEAD')).stdout.trim()
  original['staged-note.txt'] = 'staged fixture contents\n'
  original['untracked-note.txt'] = 'untracked fixture contents\n'
  for (const file of ['staged-note.txt', 'untracked-note.txt']) {
    await fs.writeFile(path.join(workspace, file), original[file])
  }
  await git('add', 'staged-note.txt')
  await fs.writeFile(
    path.join(folder, 'fixture.json'),
    JSON.stringify(
      {
        workspace,
        base,
        original,
        declaration,
        consumer,
        live,
        liveBefore,
        liveAfter,
        oldName,
        newName,
        sessionId: 'rename-qa',
        project: 'tsconfig.json',
      },
      null,
      2,
    ) + '\n',
  )

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'native-qa': {
            displayName: 'Offline QA',
            protocol: 'openai-completions',
            baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
            apiKeyEnv: 'QA_TOKEN',
            models: [{ id: 'unused' }],
          },
        },
        defaultProvider: 'native-qa',
        defaultModel: 'unused',
      },
    }),
  )
  await fs.writeFile(
    path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { QA_TOKEN: 'synthetic' } }),
  )

  let executable, entry, main
  if (portable) {
    // Run a private copy of the unpacked artifact, including the original packaged worker and renderer.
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
    await fs.copyFile(driver, path.join(app, 'rename-retrieval-native.cjs'))
    await fs.writeFile(manifest, JSON.stringify({ ...pkg, main: 'rename-retrieval-native.cjs' }))
    executable = path.join(copy, 'I-Harness.exe')
    entry = []
    main = path.join(app, pkg.main)
  } else {
    // Build where Dev actually builds. Staging across volumes embeds different esbuild module paths.
    // Only the reproducible Dev build is shared. Electron state, Git input and the model endpoint remain private to this run.
    const app = path.join(repo, 'apps/desktop')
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
    'rename-qa',
    '--ih-profile',
    'native-qa',
    '--model',
    'unused',
  ]
  await fs.writeFile(
    path.join(folder, 'launch.json'),
    JSON.stringify({ executable, args, main, workspace }, null, 2) + '\n',
  )
  let result
  try {
    result = await run(executable, args, {
      cwd: folder,
      env,
      windowsHide: true,
      timeout: 220_000,
      maxBuffer: 4e6,
    })
  } catch (error) {
    result = error
  }
  await Promise.all([
    fs.writeFile(path.join(folder, 'electron.stdout.log'), result.stdout ?? ''),
    fs.writeFile(path.join(folder, 'electron.stderr.log'), result.stderr ?? ''),
  ])
  assert.equal(modelRequests, 0, 'Unexpected request to the local model trap')
  const failure = await fs.readFile(path.join(folder, 'error.txt'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  assert.ok(!failure, failure)
  if (result instanceof Error) throw result
  const renderer = JSON.parse(await fs.readFile(path.join(folder, 'renderer.json'), 'utf8'))
  const proof = { ...renderer, modelRequests, folder }
  const json = JSON.stringify(proof)
  await fs.writeFile(path.join(folder, 'verified.json'), json + '\n')
  console.log(json)
} catch (error) {
  await fs.writeFile(path.join(folder, 'runner-error.txt'), String(error.stack) + '\n')
  throw error
} finally {
  await new Promise((resolve) => server.close(resolve))
}
