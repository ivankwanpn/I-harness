import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
export async function seedReferences(workspace) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true }).trim()
  await mkdir(workspace, { recursive: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  const files = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true },
      include: ['*.ts'],
    }),
    'domain.ts': '\uFEFF/* 運費 🚀 */ export function quote(n: number) { return n+2 }\r\n',
    'uses.ts':
      [
        "import {quote as shipping} from './domain'",
        ...Array.from({ length: 54 }, (_, i) => 'export const bill' + i + ' = /* 😀 */ shipping(' + i + ')'),
      ].join('\r\n') + '\r\n',
    'shadow.ts': 'function quote(n: number) { return n-1 }; export const different = quote(3) // quote\n',
  }
  for (const [p, v] of Object.entries(files)) await writeFile(path.join(workspace, p), v)
  git('add', '.')
  git('-c', 'user.name=Neo QA', '-c', 'user.email=synthetic@invalid.test', 'commit', '-qm', 'Shipping quotes')
  return {
    files,
    revision: git('rev-parse', 'HEAD'),
    git,
    query: { path: 'domain.ts', offset: Buffer.byteLength(files['domain.ts'].split('quote')[0]) },
  }
}
