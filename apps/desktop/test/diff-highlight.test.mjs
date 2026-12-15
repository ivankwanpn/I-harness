import { expect, it } from 'vitest'
import { languageOf, tokenizeLine } from '../src/diff-highlight.mjs'

const joined = (tokens) => tokens.map((token) => token.text).join('')
const tones = (language, text) =>
  tokenizeLine(language, text)
    .filter((token) => token.kind !== 'plain')
    .map((token) => [token.kind, token.text])

it('maps known extensions to a language and keeps unknown files plain', () => {
  expect(languageOf('src/packages/app.tsx')).toBe('ts')
  expect(languageOf('lib\\tool.mjs')).toBe('js')
  expect(languageOf('README.json')).toBe('json')
  expect(languageOf('styles/site.css')).toBe('css')
  expect(languageOf('index.html')).toBe('markup')
  expect(languageOf('docs/guide.md')).toBe('markdown')
  expect(languageOf('scripts/run.py')).toBe('python')
  expect(languageOf('scripts/run.ps1')).toBe('powershell')
  expect(languageOf('scripts/run.sh')).toBe('shell')
  expect(languageOf('config/app.yaml')).toBe('config')
  expect(languageOf('LICENSE')).toBe('text')
  expect(tokenizeLine('text', 'const value = 1')).toEqual([{ kind: 'plain', text: 'const value = 1' }])
})

it('splits JavaScript and TypeScript without changing the text', () => {
  const line = "  const total = compute('text', 42) // note"
  expect(joined(tokenizeLine('js', line))).toBe(line)
  expect(tones('js', line)).toEqual([
    ['keyword', 'const'],
    ['call', 'compute'],
    ['string', "'text'"],
    ['number', '42'],
    ['comment', '// note'],
  ])
  const typed = 'export function read(value: string): number {'
  expect(joined(tokenizeLine('ts', typed))).toBe(typed)
  expect(tones('ts', typed)).toEqual([
    ['keyword', 'export'],
    ['keyword', 'function'],
    ['call', 'read'],
    ['keyword', 'string'],
    ['keyword', 'number'],
  ])
  expect(tones('js', '/* block */ return `tick ${n}`')).toEqual([
    ['comment', '/* block */'],
    ['keyword', 'return'],
    ['string', '`tick ${n}`'],
  ])
  expect(joined(tokenizeLine('js', "'unterminated value"))).toBe("'unterminated value")
})

it('colours JSON properties, strings and numbers', () => {
  const line = '  "path": "src/app.ts", "count": 2, "ok": true'
  expect(joined(tokenizeLine('json', line))).toBe(line)
  expect(tones('json', line)).toEqual([
    ['property', '"path"'],
    ['string', '"src/app.ts"'],
    ['property', '"count"'],
    ['number', '2'],
    ['property', '"ok"'],
    ['keyword', 'true'],
  ])
})

it('colours CSS properties, at-rules, variables and lengths', () => {
  const line = '@media (max-width: 600px) { color: var(--ih-text); }'
  expect(joined(tokenizeLine('css', line))).toBe(line)
  expect(tones('css', line)).toEqual([
    ['keyword', '@media'],
    ['property', 'max-width'],
    ['number', '600px'],
    ['property', 'color'],
    ['call', 'var'],
    ['variable', '--ih-text'],
  ])
})

it('colours markup tags, attributes and values', () => {
  const line = '<button type="button" className="x">text</button>'
  expect(joined(tokenizeLine('markup', line))).toBe(line)
  expect(tones('markup', line)).toEqual([
    ['tag', 'button'],
    ['attr', 'type'],
    ['string', '"button"'],
    ['attr', 'className'],
    ['string', '"x"'],
    ['tag', 'button'],
  ])
})

it('colours markdown headings and code spans', () => {
  expect(tones('markdown', '## Title')).toEqual([['keyword', '## Title']])
  expect(tones('markdown', 'run `npm test` now')).toEqual([['string', '`npm test`']])
})

it('colours Python, PowerShell, shell and configuration syntax', () => {
  expect(tones('python', 'def run(value):')).toEqual([
    ['keyword', 'def'],
    ['call', 'run'],
  ])
  expect(tones('python', 'x = 3  # note')).toEqual([
    ['number', '3'],
    ['comment', '# note'],
  ])
  expect(tones('powershell', '$count = Write-Output "hi"')).toEqual([
    ['variable', '$count'],
    ['call', 'Write-Output'],
    ['string', '"hi"'],
  ])
  expect(tones('shell', 'if [ -f file ]; then echo "$HOME"; fi')).toEqual([
    ['keyword', 'if'],
    ['keyword', 'then'],
    ['string', '"$HOME"'],
    ['keyword', 'fi'],
  ])
  expect(tones('config', 'name: "demo"  # note')).toEqual([
    ['property', 'name'],
    ['string', '"demo"'],
    ['comment', '# note'],
  ])
})
