import { TextDecoder } from 'node:util'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const binaryControl = /[\u0000-\u0008\u000e-\u001f\u007f]/u
const namedDeclaration =
  /^\s*(?:(?:export|default|declare|async|abstract|public|private|protected|static|pub|unsafe|sealed|partial|final|override|readonly)\s+)*(?:function\s*\*\s*|(?:function|class|interface|type|enum|namespace|struct|trait|def|fn|func(?:\s+\([^)]*\))?|record|module)\s+)([\p{ID_Start}_$][\p{ID_Continue}$]*)/u
const topLevelVariable = /^\uFEFF?(?:export\s+)?(?:const|let|var)\s+([\p{ID_Start}_$][\p{ID_Continue}$]*)/u
const method =
  /^\s+(?:(?:async|static|public|private|protected|override|get|set)\s+)*(?!(?:if|for|while|switch|catch|with|return|function)\s*\()([#\p{ID_Start}_$][\p{ID_Continue}$]*)\s*\([^;]*\)\s*(?::[^={]*)?\{/u
const licenseMarker = /\b(?:SPDX-License-Identifier|copyright|licensed under|all rights reserved)\b/iu

function* lines(bytes) {
  let start = 0
  let number = 1
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 10 && bytes[i] !== 13) continue
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++
    yield { start, end: i + 1, number }
    start = i + 1
    number++
  }
  if (start < bytes.length) yield { start, end: bytes.length, number }
}

function headerEnd(source) {
  // A marked, leading license banner can be omitted without indexing it in every file.
  const head = source.slice(0, 8192)
  const banner =
    /^\uFEFF?[ \t]*(?:\/\*[\s\S]*?\*\/[ \t]*(?=\r\n|\r|\n|$)(?:\r\n|\r|\n)?|(?:[ \t]*(?:\/\/|#(?![!]))[^\r\n]*(?:\r\n|\r|\n|$))+)/u.exec(
      head,
    )?.[0]
  if (!banner || !licenseMarker.test(banner)) return 0
  // Avoid mistaking an incomplete prefix of a long line-comment banner for its end.
  if (banner.length === head.length && head.length < source.length) return 0
  return Buffer.byteLength(banner)
}

export function readSource(bytes, path, version, { maxChunkBytes, maxChunkLines }) {
  let source
  try {
    source = utf8.decode(bytes)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return { excluded: true, chunks: [] }
  }
  if (binaryControl.test(source)) return { excluded: true, chunks: [] }

  const skip = headerEnd(source)
  const chunks = []
  let startByte = -1
  let endByte = 0
  let startLine
  let endLine
  let symbol
  let declaration = false

  function emit() {
    if (startByte < 0) return
    const text = utf8.decode(bytes.subarray(startByte, endByte))
    if (text.trim()) {
      const snippet = Object.freeze({ path, version, startByte, endByte, startLine, endLine, text, symbol })
      chunks.push({ snippet, declaration })
    }
    startByte = -1
    declaration = false
  }

  for (const line of lines(bytes)) {
    if (line.start < skip) continue
    // 512 bytes is enough to recognize a heading. Decode only at valid UTF-8 boundaries.
    const prefixEnd = byteBoundary(bytes, Math.min(line.end, line.start + 512))
    const prefix = utf8.decode(bytes.subarray(line.start, prefixEnd))
    const heading = (namedDeclaration.exec(prefix) ??
      topLevelVariable.exec(prefix) ??
      method.exec(prefix))?.[1]
    if (heading) {
      emit()
      symbol = heading
      declaration = true
    } else if (
      startByte >= 0 &&
      (line.end - startByte > maxChunkBytes || line.number - startLine >= maxChunkLines)
    ) {
      emit()
    }

    let offset = line.start
    while (offset < line.end) {
      if (startByte < 0) {
        startByte = offset
        startLine = line.number
      }
      endByte = byteBoundary(bytes, Math.min(line.end, startByte + maxChunkBytes))
      endLine = line.number
      offset = endByte
      if (offset < line.end) emit()
    }
  }
  emit()
  return { excluded: false, chunks }
}

function byteBoundary(bytes, end) {
  while ((bytes[end] & 0xc0) === 0x80) end--
  if (bytes[end - 1] === 13 && bytes[end] === 10) end--
  return end
}
