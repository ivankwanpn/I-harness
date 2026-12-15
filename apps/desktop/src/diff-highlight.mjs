// Dependency-free tokenizer for inline diff lines. It only splits the text
// into coloured runs: joining every token's text reproduces the line exactly.
// It never parses a file, evaluates anything or reads the disk.

const JS_WORDS = new Set(
  (
    'as async await break case catch class const continue debugger default delete do else enum export extends ' +
    'false finally for from function get if implements import in instanceof interface is keyof let namespace never ' +
    'new null of package private protected public readonly return satisfies set static super switch this throw true ' +
    'try type typeof undefined unknown var void while with yield'
  ).split(' '),
)
const TS_WORDS = new Set([
  ...JS_WORDS,
  'abstract',
  'any',
  'asserts',
  'bigint',
  'boolean',
  'declare',
  'infer',
  'module',
  'number',
  'object',
  'override',
  'require',
  'string',
  'symbol',
])
const PY_WORDS = new Set(
  (
    'and as assert async await break class continue def del elif else except False finally for from global if import in ' +
    'is lambda None nonlocal not or pass raise return True try while with yield self cls'
  ).split(' '),
)
const PS_WORDS = new Set(
  (
    'begin break catch class continue data default do dynamicparam else elseif end enum exit filter finally for foreach ' +
    'from function hidden if in param process return static switch throw trap try until using while workflow'
  ).split(' '),
)
const SH_WORDS = new Set(
  (
    'case do done elif else esac export fi for function if in local readonly return select set then time until unset while'
  ).split(' '),
)
const CSS_AT = new Set(['charset', 'container', 'font-face', 'import', 'keyframes', 'layer', 'media', 'namespace', 'page', 'property', 'scope', 'supports'])
const CONF_WORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~'])

const WORD = /[A-Za-z_$][\w$-]*/y
const NUMBER = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)n?/y
const CSS_NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/y
const SHELL_WORD = /\$?(?:\{[^}]*\}|[A-Za-z_][\w]*)/y
const IDENTIFIER = /[A-Za-z_$][\w$]*/y

/** @param {string} path */
export function languageOf(path) {
  const name = String(path ?? '').toLowerCase().split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  const ext = dot < 0 ? '' : name.slice(dot + 1)
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) return 'js'
  if (['ts', 'mts', 'cts', 'tsx'].includes(ext)) return 'ts'
  if (ext === 'json' || ext === 'jsonc') return 'json'
  if (['css', 'scss', 'less'].includes(ext)) return 'css'
  if (['html', 'htm', 'xml', 'svg', 'xhtml'].includes(ext)) return 'markup'
  if (['md', 'markdown', 'mdx'].includes(ext)) return 'markdown'
  if (ext === 'py') return 'python'
  if (['ps1', 'psm1', 'psd1'].includes(ext)) return 'powershell'
  if (['sh', 'bash', 'zsh'].includes(ext)) return 'shell'
  if (['yml', 'yaml', 'toml', 'ini', 'conf', 'properties', 'env'].includes(ext)) return 'config'
  return 'text'
}

function pushToken(out, kind, text) {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.kind === kind && kind === 'plain') last.text += text
  else out.push({ kind, text })
}

function numberAt(text, at) {
  NUMBER.lastIndex = at
  const match = NUMBER.exec(text)
  if (!match || match.index !== at) return undefined
  const end = at + match[0].length
  // A number that runs into an identifier (e.g. `1abc`) is left plain.
  return end < text.length && /[A-Za-z_$]/.test(text[end]) ? undefined : match[0]
}

function wordAt(text, at, pattern = WORD) {
  pattern.lastIndex = at
  const match = pattern.exec(text)
  return match && match.index === at ? match[0] : undefined
}

function stringEnd(text, at) {
  const quote = text[at]
  let i = at + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    i += 1
  }
  return text.length
}

function scanCode(text, { words, lineComment, blockComment = false, quotes, hashComment = false, shell = false, cmdlet = false }) {
  const out = []
  let plain = ''
  const emit = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (blockComment && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      const stop = end < 0 ? text.length : end + 2
      emit('comment', text.slice(i, stop))
      i = stop
      continue
    }
    if ((lineComment && text.startsWith(lineComment, i)) || (hashComment && ch === '#')) {
      emit('comment', text.slice(i))
      break
    }
    if (quotes.includes(ch)) {
      const stop = stringEnd(text, i)
      emit('string', text.slice(i, stop))
      i = stop
      continue
    }
    if (shell && ch === '$') {
      const word = wordAt(text, i, SHELL_WORD)
      if (word) {
        emit('variable', word)
        i += word.length
        continue
      }
    }
    if (ch >= '0' && ch <= '9') {
      const value = numberAt(text, i)
      if (value !== undefined) {
        emit('number', value)
        i += value.length
        continue
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const word = wordAt(text, i)
      if (word) {
        let after = i + word.length
        while (after < text.length && /\s/.test(text[after])) after += 1
        if (words.has(word)) emit('keyword', word)
        else if (text[after] === '(' || (cmdlet && /^[A-Z][a-z]+-[A-Z]/.test(word))) emit('call', word)
        else plain += word
        i += word.length
        continue
      }
    }
    plain += ch
    i += 1
  }
  if (plain) pushToken(out, 'plain', plain)
  return out
}

function scanJson(text) {
  const out = []
  let plain = ''
  const emit = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      const stop = stringEnd(text, i)
      let after = stop
      while (after < text.length && /\s/.test(text[after])) after += 1
      emit(text[after] === ':' ? 'property' : 'string', text.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const value = numberAt(text, i)
      if (value !== undefined) {
        emit('number', value)
        i += value.length
        continue
      }
    }
    if (/[A-Za-z]/.test(ch)) {
      const word = wordAt(text, i)
      if (word) {
        if (word === 'true' || word === 'false' || word === 'null') emit('keyword', word)
        else plain += word
        i += word.length
        continue
      }
    }
    plain += ch
    i += 1
  }
  if (plain) pushToken(out, 'plain', plain)
  return out
}

function scanCss(text) {
  const out = []
  let plain = ''
  const emit = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      const stop = end < 0 ? text.length : end + 2
      emit('comment', text.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '"' || ch === "'") {
      const stop = stringEnd(text, i)
      emit('string', text.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '@') {
      const word = wordAt(text, i + 1)
      if (word && CSS_AT.has(word.toLowerCase())) {
        emit('keyword', '@' + word)
        i += 1 + word.length
        continue
      }
    }
    if (ch === '#' && /[0-9a-fA-F]/.test(text[i + 1] ?? '')) {
      const match = /^#[0-9a-fA-F]{3,8}\b/.exec(text.slice(i))
      if (match) {
        emit('number', match[0])
        i += match[0].length
        continue
      }
    }
    if (ch === '-' && text[i + 1] === '-') {
      const match = /^--[\w-]+/.exec(text.slice(i))
      if (match) {
        emit('variable', match[0])
        i += match[0].length
        continue
      }
    }
    if ((ch >= '0' && ch <= '9') || (ch === '-' && /[0-9.]/.test(text[i + 1] ?? ''))) {
      CSS_NUMBER.lastIndex = i
      const match = CSS_NUMBER.exec(text)
      if (match && match.index === i) {
        emit('number', match[0])
        i += match[0].length
        continue
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const word = wordAt(text, i)
      if (word) {
        let after = i + word.length
        while (after < text.length && /\s/.test(text[after])) after += 1
        if (text[after] === ':' && text[after + 1] !== ':') emit('property', word)
        else if (text[after] === '(') emit('call', word)
        else plain += word
        i += word.length
        continue
      }
    }
    plain += ch
    i += 1
  }
  if (plain) pushToken(out, 'plain', plain)
  return out
}

function scanMarkup(text) {
  const out = []
  let plain = ''
  let tag = false
  let waiting = false
  const emit = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  const flush = () => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      const stop = end < 0 ? text.length : end + 3
      emit('comment', text.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '<') {
      flush()
      pushToken(out, 'plain', ch)
      i += 1
      if (text[i] === '/') {
        pushToken(out, 'plain', '/')
        i += 1
      }
      const name = wordAt(text, i)
      if (!name) continue
      pushToken(out, 'tag', name)
      i += name.length
      tag = true
      waiting = true
      continue
    }
    if (tag && ch === '>') {
      flush()
      pushToken(out, 'plain', ch)
      tag = false
      waiting = false
      i += 1
      continue
    }
    if (tag && ch === '"' || (tag && ch === "'")) {
      const stop = stringEnd(text, i)
      emit('string', text.slice(i, stop))
      waiting = false
      i = stop
      continue
    }
    if (tag && /[A-Za-z_:@-]/.test(ch) && waiting) {
      const word = wordAt(text, i, /[A-Za-z_:@][\w:.-]*/y)
      if (word) {
        let after = i + word.length
        while (after < text.length && /\s/.test(text[after])) after += 1
        if (text[after] === '=') emit('attr', word)
        else plain += word
        i += word.length
        waiting = false
        continue
      }
    }
    if (tag && ch === '=') {
      flush()
      pushToken(out, 'plain', ch)
      waiting = true
      i += 1
      continue
    }
    if (tag && /\s/.test(ch)) {
      flush()
      pushToken(out, 'plain', ch)
      waiting = true
      i += 1
      continue
    }
    plain += ch
    i += 1
  }
  flush()
  return out
}

function scanMarkdown(text) {
  const heading = /^\s{0,3}#{1,6}(?:\s|$)/
  if (heading.test(text)) return [{ kind: 'keyword', text }]
  const out = []
  let plain = ''
  const push = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== '`') j += 1
      const stop = j < text.length ? j + 1 : text.length
      push('string', text.slice(i, stop))
      i = stop
      continue
    }
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2)
      if (end > i) {
        push('keyword', text.slice(i, end + 2))
        i = end + 2
        continue
      }
    }
    plain += ch
    i += 1
  }
  if (plain) pushToken(out, 'plain', plain)
  return out
}

function scanConfig(text) {
  const out = []
  let plain = ''
  const emit = (kind, value) => {
    if (plain) pushToken(out, 'plain', plain)
    plain = ''
    pushToken(out, kind, value)
  }
  let i = 0
  let first = true
  while (i < text.length) {
    const ch = text[i]
    if (ch === '#') {
      emit('comment', text.slice(i))
      break
    }
    if (ch === '"' || ch === "'") {
      const stop = stringEnd(text, i)
      emit('string', text.slice(i, stop))
      i = stop
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const word = wordAt(text, i, /[A-Za-z_][\w.-]*/y)
      if (word) {
        let after = i + word.length
        while (after < text.length && /\s/.test(text[after])) after += 1
        if (first && (text[after] === ':' || text[after] === '=')) emit('property', word)
        else if (CONF_WORDS.has(word.toLowerCase())) emit('keyword', word)
        else plain += word
        i += word.length
        first = false
        continue
      }
    }
    if (ch >= '0' && ch <= '9') {
      const value = numberAt(text, i)
      if (value !== undefined) {
        emit('number', value)
        i += value.length
        continue
      }
    }
    if (!/\s/.test(ch)) first = false
    plain += ch
    i += 1
  }
  if (plain) pushToken(out, 'plain', plain)
  return out
}

/**
 * Colour runs for one line of source text.
 * @param {string} language result of languageOf()
 * @param {string} text line content without the diff marker
 * @returns {{ kind: string, text: string }[]} tokens whose texts join back to the line
 */
export function tokenizeLine(language, text) {
  const line = String(text ?? '')
  if (!line) return []
  switch (language) {
    case 'js':
      return scanCode(line, { words: JS_WORDS, lineComment: '//', blockComment: true, quotes: '\'"`' })
    case 'ts':
      return scanCode(line, { words: TS_WORDS, lineComment: '//', blockComment: true, quotes: '\'"`' })
    case 'json':
      return scanJson(line)
    case 'css':
      return scanCss(line)
    case 'markup':
      return scanMarkup(line)
    case 'markdown':
      return scanMarkdown(line)
    case 'python':
      return scanCode(line, { words: PY_WORDS, quotes: '\'"', hashComment: true })
    case 'powershell':
      return scanCode(line, { words: PS_WORDS, quotes: '\'"', hashComment: true, shell: true, cmdlet: true })
    case 'shell':
      return scanCode(line, { words: SH_WORDS, quotes: '\'"', hashComment: true, shell: true })
    case 'config':
      return scanConfig(line)
    default:
      return [{ kind: 'plain', text: line }]
  }
}

/** @param {string} language @param {string} line */
export function hasHighlight(language) {
  return language !== 'text'
}

export { IDENTIFIER }
