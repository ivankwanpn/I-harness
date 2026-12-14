import { parseArgs } from 'node:util'
import { localWorkspace, withResource } from '@ih-neo/local-session'

export const outputsHelp = `ih-neo outputs list [--tool NAME] [--input-id ID] [--cursor TOKEN] [--limit N] [--workspace DIR] [--session ID] [--birth DIGEST] [--json]
ih-neo outputs find --query TEXT [--ref REF] [--tool NAME] [--input-id ID] [--cursor TOKEN] [--limit N] [--workspace DIR] [--session ID] [--json]
ih-neo outputs read --ref REF [--offset N | --line N] [--limit N] [--raw [--all] | --json] [--workspace DIR] [--session ID]`
const clean = (s) =>
  String(s)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) =>
      JSON.stringify(c).slice(1, -1).replace(c, '?'),
    )
const write = (text) =>
  new Promise((resolve, reject) => process.stdout.write(text, 'utf8', (e) => (e ? reject(e) : resolve())))
export async function runOutputs(args) {
  if (args.includes('--help')) return console.log(outputsHelp)
  const kind = args[0] && !args[0].startsWith('-') ? args.shift() : 'list',
    str = { type: 'string' },
    bool = { type: 'boolean' }
  if (!['list', 'find', 'read'].includes(kind)) throw Error(outputsHelp)
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: str,
      session: str,
      birth: str,
      ref: str,
      query: str,
      tool: str,
      'input-id': str,
      cursor: str,
      limit: str,
      offset: str,
      line: str,
      raw: bool,
      all: bool,
      json: bool,
    },
  })
  const num = (s, min) => {
    if (s === undefined) return
    const n = Number(s)
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min) throw Error(outputsHelp)
    return n
  }
  if (
    (kind === 'find') !== (typeof v.query === 'string') ||
    (kind === 'read' && (!v.ref || v.cursor)) ||
    (kind !== 'read' && (v.offset !== undefined || v.line !== undefined || v.raw || v.all)) ||
    (v.offset !== undefined && v.line !== undefined) ||
    (v.raw && v.json) ||
    (v.all && (!v.raw || v.line !== undefined || v.offset !== undefined))
  )
    throw Error(outputsHelp)
  const q = {
    kind,
    ...(v.ref !== undefined && { ref: v.ref }),
    ...(v.query !== undefined && { query: v.query }),
    ...(v.tool !== undefined && { tool: v.tool }),
    ...(v['input-id'] !== undefined && { inputId: v['input-id'] }),
    ...(v.cursor !== undefined && { cursor: v.cursor }),
    ...(v.limit !== undefined && { limit: num(v.limit, 1) }),
    ...(v.offset !== undefined && { offset: num(v.offset, 0) }),
    ...(v.line !== undefined && { line: num(v.line, 1) }),
  }
  await withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    const signal = new AbortController().signal
    const saved = await ws.outputs.open(v.session ?? 'main', { birth: v.birth, cursor: q.cursor }, signal)
    try {
      let result = await saved.page(q, signal)
      if (v.json) return console.log(JSON.stringify(result))
      if (result.kind === 'unavailable')
        throw Object.assign(Error('無法讀取這筆已保存的輸出。'), { code: 'RECORDED_OUTPUT_UNAVAILABLE' })
      if (result.kind === 'read') {
        if (v.raw) {
          if (!result.record.exact) console.error('此參照提供分支保存的模型可見文字，無法核對原工具回傳。')
          for (;;) {
            await write(result.text)
            if (!v.all || result.nextOffset == null) break
            const next = result.nextOffset
            if (!Number.isSafeInteger(next) || next <= result.offset) throw Error('輸出頁位置無法核對。')
            result = await saved.page({ kind: 'read', ref: v.ref, offset: next }, signal)
            if (result.kind !== 'read' || result.offset !== next) throw Error('無法續讀同一筆輸出。')
          }
          return
        }
        console.log(
          (result.record.exact ? '已記錄的工具回傳' : '分支保存的模型可見文字') +
            ' · ' +
            result.record.tool +
            ' · ' +
            result.record.ref,
        )
        console.log(clean(result.text))
        if (result.nextOffset != null) console.log('下一頁 --offset ' + result.nextOffset)
        return
      }
      for (const row of result.rows) {
        console.log(
          row.ref +
            ' ' +
            row.tool +
            ' · ' +
            (row.errorCode ?? '已記錄') +
            (row.exact ? '' : ' · 模型可見文字') +
            (row.line !== undefined ? ' · 行 ' + row.line + ' · UTF-16 ' + row.offset : ''),
        )
        if (row.snippet !== undefined) console.log('  ' + clean(row.snippet))
      }
      if (!result.rows.length) console.log('沒有相符的已保存輸出。')
      if (result.nextCursor) console.log('下一頁 --cursor ' + result.nextCursor)
    } finally {
      saved.dispose()
    }
  })
}
