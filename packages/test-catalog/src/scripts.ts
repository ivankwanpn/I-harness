import { relativePathParts, withoutDotPrefix } from './paths.ts'

interface ScriptEntry {
  name: string
  command: string
  projects: string[]
  filters: string[]
}

export type TestScript = ScriptEntry &
  (
    | { supported: true; config?: string; reason?: never }
    | { supported: false; reason: string; config?: never }
  )

export interface TestScriptInspection {
  packageDir: string
  name: string | null
  scripts: TestScript[]
}

const testName = /(?:^|[.:_-])(?:test|tests|vitest)(?:$|[.:_-])/
const vitestInvocation =
  /^(?:(?:npx|pnpm|yarn|bunx)[ \t]+|(?:npm|pnpm|yarn|bun)[ \t]+(?:exec|run|dlx|x)[ \t]+(?:--[ \t]+)?)?(?:vitest|"vitest"|'vitest')(?=$|[\s;&|<>()])/
const lifecyclePrefix = /^(?:pre|post)/
const otherVitestCommands = new Set(['watch', 'dev', 'related', 'bench', 'init', 'list'])
const shellOperators = /[&;|<>()]/
const shellExpansion = /[$%!^\x60\\]/
const unquotedExpansion = /[*?[\]{}~]/
const projectName = /^[\p{L}\p{M}\p{N}_@./:+ -]+$/u
const forbiddenConfigPart = /^(?:\.git|git~1|node_modules|\.pnpm|\.pnpm-store)$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// JSON.parse uses the last value for a repeated key. Detect repeats before a
// second scripts object or script entry can hide a command or lifecycle hook.
function hasDuplicateKeys(text: string): boolean {
  const scopes: (Set<string> | null)[] = []
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}\[\]]/gs)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '[') scopes.push(null)
    else if (token === '}' || token === ']') scopes.pop()
    else if (colon) {
      const keys = scopes.at(-1)!
      const key = JSON.parse(token.slice(0, -colon.length)) as string
      if (keys.has(key)) return true
      keys.add(key)
    }
  }
  return false
}

function isCatalogCandidate(name: string, command: unknown): boolean {
  return testName.test(name) || (typeof command === 'string' && vitestInvocation.test(command.trimStart()))
}

// Read an intentionally small argv grammar without shell escaping, interpolation or expansion.
function tokenize(command: string): string[] | string {
  if (/[\n\r\u2028\u2029]/u.test(command)) return 'Multiline or chained shell commands are unsupported.'
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(command)) {
    return 'The script contains a control character.'
  }

  const tokens: string[] = []
  let i = 0
  while (i < command.length) {
    if (command[i] === ' ' || command[i] === '\t') {
      i++
      continue
    }

    let token = ''
    while (i < command.length && command[i] !== ' ' && command[i] !== '\t') {
      const char = command[i]!
      if (shellOperators.test(char)) return 'Shell chaining, grouping and redirection are unsupported.'
      if (shellExpansion.test(char) || unquotedExpansion.test(char) || (char === '#' && token === '')) {
        return 'Shell escapes, substitutions, comments and unquoted patterns are unsupported.'
      }
      if (char === '"' || char === "'") {
        if (token !== '' && token !== '--config=' && token !== '--project=') {
          return 'Quote a whole argument or the whole value after an option’s equals sign.'
        }
        const end = command.indexOf(char, i + 1)
        if (end === -1) return 'The script has an unterminated quote.'
        const literal = command.slice(i + 1, end)
        if (shellExpansion.test(literal))
          return 'Shell escapes and substitutions are unsupported in quoted arguments.'
        token += literal
        i = end + 1
        if (i < command.length && command[i] !== ' ' && command[i] !== '\t') {
          if (shellOperators.test(command[i]!))
            return 'Shell chaining, grouping and redirection are unsupported.'
          return 'A closing quote must end the argument.'
        }
        break
      }
      token += char
      i++
    }
    tokens.push(token)
  }
  return tokens
}

function scriptPath(value: string, allowTrailingSlash = false): string | undefined {
  const path = withoutDotPrefix(value)
  if (path.startsWith('-') || /^\p{White_Space}/u.test(path) || /(?:^|\/)\.git(?:\/|$)/i.test(path)) return
  const check = allowTrailingSlash && path.endsWith('/') ? path.slice(0, -1) : path
  if (relativePathParts(check)) return path
}

function configPath(value: string, packageDir: string): string | undefined {
  const path = withoutDotPrefix(value)
  if (path.startsWith('-') || /^\p{White_Space}/u.test(path)) return
  const parts = path.split('/')
  const target = parts.at(-1)
  if (target === '.' || target === '..') return

  const resolved = packageDir === '.' ? [] : packageDir.split('/')
  if (resolved.some((part) => forbiddenConfigPart.test(part))) return
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') {
      if (resolved.pop() === undefined) return
      continue
    }
    if (forbiddenConfigPart.test(part) || !relativePathParts(part)) return
    resolved.push(part)
  }

  // The host will join this spelling with packageDir before passing it to Vitest.
  if (!resolved[0]?.startsWith('-')) return path
}

function inspectScript(
  name: string,
  value: unknown,
  packageDir: string,
  lifecycle: boolean,
  companion?: string,
): TestScript {
  const command = typeof value === 'string' ? value : ''
  const entry = { name, command }
  const unsupported = (reason: string): TestScript => ({
    ...entry,
    supported: false,
    reason,
    projects: [],
    filters: [],
  })

  if (lifecycle) return unsupported('This script is a pre/post lifecycle companion.')
  if (companion !== undefined) {
    return unsupported('The ' + JSON.stringify(companion) + ' lifecycle companion must also run.')
  }
  if (!command.trim()) return unsupported('The script must contain a non-empty command string.')

  const tokens = tokenize(command)
  if (typeof tokens === 'string') return unsupported(tokens)
  if (tokens[0] !== 'vitest') return unsupported('Use a direct Vitest command without a wrapper or setup.')

  const projects: string[] = []
  const filters: string[] = []
  let config: string | undefined
  const explicitRun = tokens[1] === 'run'
  for (let i = explicitRun ? 2 : 1; i < tokens.length; i++) {
    const arg = tokens[i]!
    if (arg.startsWith('-')) {
      const equals = arg.indexOf('=')
      const flag = equals < 0 ? arg : arg.slice(0, equals)
      if (flag !== '--config' && flag !== '--project') {
        if (/^(?:--(?:no-)?(?:watch|ui|coverage)(?:[.=]|$)|-w$)/.test(arg)) {
          return unsupported('Vitest watch, UI and coverage options are unsupported.')
        }
        return unsupported('Unsupported Vitest option ' + JSON.stringify(flag) + '.')
      }
      const optionValue = equals < 0 ? tokens[++i] : arg.slice(equals + 1)
      if (!optionValue || optionValue.startsWith('-')) return unsupported(flag + ' requires a value.')
      if (flag === '--config') {
        if (config !== undefined) return unsupported('Specify --config only once.')
        config = configPath(optionValue, packageDir)
        if (!config)
          return unsupported('--config requires a safe package-relative file path within the repository.')
      } else {
        if (!projectName.test(optionValue) || optionValue.trim() !== optionValue) {
          return unsupported('--project requires a literal project name.')
        }
        projects.push(optionValue)
      }
      continue
    }

    if (!explicitRun && filters.length === 0) {
      if (arg === 'run') return unsupported('Put run directly after vitest.')
      if (otherVitestCommands.has(arg)) {
        return unsupported('Other Vitest commands are unsupported, including ' + JSON.stringify(arg) + '.')
      }
    }
    const filter = scriptPath(arg, true)
    if (filter === undefined) return unsupported('Vitest filters must be safe package-relative paths.')
    filters.push(filter)
  }
  return { ...entry, supported: true, ...(config === undefined ? {} : { config }), projects, filters }
}

export function inspectTestScripts(manifestText: string, packageDir = '.'): TestScriptInspection {
  const dir = withoutDotPrefix(packageDir)
  if (!packageDir || (dir !== '' && dir !== '.' && !scriptPath(dir))) {
    throw new TypeError('packageDir must be a safe repository-relative directory.')
  }

  const result: TestScriptInspection = { packageDir: dir || '.', name: null, scripts: [] }
  let manifest: unknown
  try {
    manifest = JSON.parse(manifestText)
  } catch {
    return result
  }
  if (!isRecord(manifest) || hasDuplicateKeys(manifestText)) return result

  if (typeof manifest.name === 'string' && manifest.name.trim()) result.name = manifest.name
  if (!isRecord(manifest.scripts)) return result

  const scripts = manifest.scripts
  for (const name of Object.keys(scripts).sort()) {
    if (!name) continue
    const base = name.replace(lifecyclePrefix, '')
    const lifecycle = base !== name && isCatalogCandidate(base, scripts[base])
    if (!lifecycle && !isCatalogCandidate(name, scripts[name])) continue
    const companion = ['pre' + name, 'post' + name].find((hook) => Object.hasOwn(scripts, hook))
    result.scripts.push(inspectScript(name, scripts[name], result.packageDir, lifecycle, companion))
  }
  return result
}
