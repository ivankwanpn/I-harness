import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

/** One rate is exported, re-exported, and called in a downstream package. All source is synthetic. */
export async function seedProjectReferences(workspace, { extraScopes = 0, extraCandidates = 0 } = {}) {
  await fs.mkdir(workspace, { recursive: true })
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-01-05T12:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-05T12:00:00Z',
      },
    }).trim()
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  const project = (refs, aliases) => ({
    compilerOptions: {
      strict: true,
      composite: true,
      declaration: true,
      rootDir: 'src',
      outDir: 'lib',
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      ...(aliases && { baseUrl: '.', paths: aliases }),
    },
    include: ['src'],
    references: refs.map((path) => ({ path })),
  })
  const f = 'packages/rates/src/rate.ts',
    consumer = 'packages/orders/src/book.ts'
  const files = {
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        { path: './packages/orders' },
        ...Array.from({ length: extraScopes }, (_, i) => ({ path: './sections/s' + i })),
      ],
    }),
    'packages/rates/tsconfig.json': JSON.stringify(project([])),
    [f]: '\uFEFF/* 運費 🚀 */ export function quote(n: number) { return n + 2 }\r\n',
    'packages/tariff/tsconfig.json': JSON.stringify(
      project(['../rates'], { '@rates/*': ['../rates/lib/*'] }),
    ),
    'packages/tariff/src/index.ts': "export { quote as estimate } from '@rates/rate.js'\r\n",
    'packages/orders/tsconfig.json': JSON.stringify(
      project(['../tariff'], { '@tariff': ['../tariff/lib/index.js'] }),
    ),
    [consumer]:
      [
        "import { estimate as shipping } from '@tariff'",
        ...Array.from(
          { length: 24 },
          (_, i) => 'export const invoice' + i + ' = /* 😀 */ shipping(' + i + ')',
        ),
      ].join('\r\n') + '\r\n',
    'packages/orders/src/shadow.ts':
      'export function shipping(n:number) { return n }\nexport const unrelated = shipping(0) // quote\n',
    'detached/tsconfig.json': JSON.stringify(project([])),
    'detached/src/unrelated.ts':
      'export function quote(n:number) { return n }\nexport const unrelated=quote(1)\n',
  }
  for (let i = 0; i < extraScopes; i++)
    files['sections/s' + i + '/tsconfig.json'] = JSON.stringify({
      compilerOptions: { composite: true },
      files: [],
      references: [{ path: '../../packages/rates' }],
    })
  for (let i = 0; i < extraCandidates; i++)
    files['detached/tsconfig.audit' + i + '.json'] = JSON.stringify({ files: ['src/unrelated.ts'] })
  for (const [name, text] of Object.entries(files)) {
    const dest = path.join(workspace, name)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, text)
  }
  git('add', '.')
  git(
    '-c',
    'user.name=Neo QA',
    '-c',
    'user.email=qa@invalid.test',
    'commit',
    '-qm',
    'Shipping rate and its declared consumers',
  )
  return {
    files,
    git,
    revision: git('rev-parse', 'HEAD'),
    path: f,
    consumer,
    offset: Buffer.byteLength(files[f].split('quote')[0]),
    column: files[f].indexOf('quote') + 1,
  }
}
