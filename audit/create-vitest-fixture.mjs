// Creates only a synthetic project. Dependency installation is an explicit external preparation step.
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export async function createVitestFixture(dir, version = '3.2.7') {
  await fs.mkdir(dir, { recursive: true })
  const entries = {
    'package.json':
      JSON.stringify(
        {
          name: 'ih-neo-freight-qa',
          version: '1.0.0',
          private: true,
          type: 'module',
          scripts: {
            test: 'vitest run --config vitest.config.mts test/fees.test.ts',
            'test:background': 'vitest run --config vitest.config.mts background/slow.test.ts',
            'test:empty': 'vitest run --config vitest.config.mts empty.test.ts',
            'test:full': 'node generate-fixtures.mjs && vitest run',
          },
          devDependencies: { vitest: version },
        },
        null,
        2,
      ) + '\n',
    'vitest.config.mts':
      "import {defineConfig} from 'vitest/config'\nexport default defineConfig({test:{include:['test/**/*.test.ts','background/**/*.test.ts']}})\n",
    'src/fees.ts': 'export function freight(n:number){return n + 2}\n',
    'test/fees.test.ts':
      "import{it,expect}from'vitest';import fs from'node:fs/promises';import{freight}from'../src/fees';\nit('records the customer freight',()=>expect(freight(5)).toBe(7));it('creates a private test fixture',async()=>{await fs.writeFile('generated-during-suite.txt','local');expect(await fs.readFile('generated-during-suite.txt','utf8')).toBe('local')});it.skip('skipped case',()=>{});it.todo('planned case')\n",
    'background/slow.test.ts':
      "import{it,expect}from'vitest';it('keeps calculating while the user asks a question',async()=>{await new Promise(r=>setTimeout(r,5000));expect(7).toBe(7)},10000)\n",
    '.gitignore': 'node_modules/\ngenerated-during-suite.txt\n',
  }
  for (const [name, data] of Object.entries(entries)) {
    const file = path.join(dir, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data, { flag: 'wx' })
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2]) throw Error('Provide an empty destination directory.')
  await createVitestFixture(path.resolve(process.argv[2]), process.argv[3])
}
