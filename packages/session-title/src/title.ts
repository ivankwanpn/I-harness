import { Buffer } from 'node:buffer'

export const MAX_GRAPHEMES = 36
export const MAX_TITLE_BYTES = 256
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' })
const ellipsis = '…'
const ellipsisBytes = Buffer.byteLength(ellipsis)

// Allow joiners in scripts and emoji. Reject directional overrides and nonprinting controls.
const unsafe = /[\p{Bidi_Control}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00ad\u200b\u2060-\u206f\ufeff]/u
const visible = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u
const image = /data:image\/|!\[[^\]]*\]\(|<img\b/iu
const markup = /`|\*\*|!\[|\]\(|<\/?[a-z][^<>]*>|^(?:#{1,6}|[-+*>])\s/iu
const label = /^(?:title|標題|标题)\s*[:：]/iu
const shell = /^(?:[$%>]\s|PS .*?>|[\w.-]+\.(?:exe|cmd|sh)\b|\w+=\S)/iu
// Match lower-case invocations, preserving headings like "Git branch labels" and "Node 24".
const command =
  /^(?:cd|ls|cat|echo|sudo|git|npm|npx|pnpm|yarn|bun|node|deno|python3?|pip3?|cargo|docker|curl|bash|sh|pwsh|powershell|cmd|rg|grep)\s+[a-z./@"']/u
const buildCommand = /^(?:go (?:build|test|run|get|mod|install|fmt|vet)\b|make [\w.-]+$)/u
const argumentsOrPipe = /(?:^|\s)--?[\w-]+(?:=|\s|$)|&&|\|\||\s\|\s/u
const path = /\\|:\/|(?:^|[\s"'(=])(?:~|\.{1,2})?\/\S|\/[^\s/]+\/|\/[^\s/]*\.\w/u
const relativePath = /^(?![A-Z]{1,6}\/[A-Z\d]{1,6}$)[\w.-]+\/[\w.-]+$/u

function hasContent(text: string): boolean {
  // Some Hangul fillers are letters. Ignore them for this check without removing emoji joiners.
  return visible.test(text.replace(/\p{Default_Ignorable_Code_Point}/gu, ''))
}

export function isExcerpt(text: string): boolean {
  return text.isWellFormed() && !unsafe.test(text) && hasContent(text) && !image.test(text)
}

function commandOrPath(text: string): boolean {
  return (
    shell.test(text) ||
    command.test(text) ||
    buildCommand.test(text) ||
    argumentsOrPipe.test(text) ||
    path.test(text) ||
    relativePath.test(text)
  )
}

function titleLine(text: string): boolean {
  return isExcerpt(text) && !markup.test(text) && !label.test(text) && !commandOrPath(text)
}

// Reserve room for the ellipsis only if the complete title actually exceeds a limit.
function fit(text: string, shorten: boolean): string | undefined {
  let count = 0
  let bytes = 0
  let end = 0
  for (const { index, segment } of graphemes.segment(text)) {
    count++
    bytes += Buffer.byteLength(segment)
    if (count > MAX_GRAPHEMES || bytes > MAX_TITLE_BYTES) {
      if (!shorten) return
      let prefix = text.slice(0, end)
      const space = prefix.lastIndexOf(' ')
      if (space > end * 0.65 && /\w$/u.test(prefix) && /\w/u.test(text[end] ?? '')) {
        prefix = prefix.slice(0, space)
      }
      return hasContent(prefix) ? prefix.trimEnd() + ellipsis : undefined
    }
    if (count < MAX_GRAPHEMES && bytes + ellipsisBytes <= MAX_TITLE_BYTES) {
      end = index + segment.length
    }
  }
  return text
}

/** First useful line of a human-authored prompt. Never generate a placeholder from metadata. */
export function localSessionTitle(text: string): string | undefined {
  if (typeof text !== 'string' || text.length > 65_536 || !text.isWellFormed()) return
  // Only strip complete color/style sequences. Other escapes can hide a multi-line payload.
  const plain = text.replace(/(?:\x1b\[|\x9b)[\d;:]*m/gu, '')
  if (/[\x1b\x90-\x9f]/u.test(plain)) return
  let fence: string | undefined
  for (const raw of plain.split(/[\r\n\u2028\u2029]/u)) {
    const line = raw.trim()
    const marker = /^(?:`{3,}|~{3,})/u.exec(line)?.[0]
    if (fence) {
      if (marker === line && line.startsWith(fence)) fence = undefined
      continue
    }
    fence = marker
    if (fence) continue
    const clean = line
      .replace(/^(?:#{1,6}|[-*+])\s+/u, '')
      .replace(/\*\*([^*]+)\*\*/gu, '$1')
      .replace(/`([^`]+)`/gu, (_, code: string) => (commandOrPath(code.trim()) ? ' ' : code))
      .replace(/\s+/gu, ' ')
      .trim()
    // A later file reference need not hide a complete, safe opening thought.
    // Check the whole line for unsafe content, and only use an opening
    // excerpt if it ends before a separate command, URL or path token.
    if (!titleLine(clean)) {
      if (
        !isExcerpt(clean) ||
        markup.test(clean) ||
        shell.test(clean) ||
        label.test(clean) ||
        command.test(clean) ||
        buildCommand.test(clean)
      )
        continue
      const prefix = fit(clean, true)
      if (!prefix || prefix === clean) continue
      const next = clean.slice(prefix.length - ellipsis.length).search(/[\s。！？；，、,;!?]/u)
      if (next < 0) continue
      const unit = clean.slice(0, prefix.length - ellipsis.length + next)
      if (titleLine(unit) && titleLine(prefix)) return prefix
      continue
    }
    const candidate = fit(clean, true)
    if (candidate) return candidate
  }
}

/** Suggestions and user edits must already fit. A clipped model response is never a draft. */
export function checkedTitle(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > MAX_TITLE_BYTES ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
    return
  const text = value.replace(/\s+/gu, ' ').trim()
  if (titleLine(text)) return fit(text, false)
}
