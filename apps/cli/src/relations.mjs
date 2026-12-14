import { parseArgs } from 'node:util'
import { localWorkspace, withResource } from '@ih-neo/local-session'

export const relationsHelp =
  'ih-neo relations --session ID [--birth DIGEST] [--limit N --cursor TOKEN | --review JOB_ID] [--workspace DIR] [--json]'
export async function runRelations(args) {
  if (args.includes('--help')) return console.log(relationsHelp)
  const str = { type: 'string' }
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: str,
      session: str,
      birth: str,
      limit: str,
      cursor: str,
      review: str,
      json: { type: 'boolean' },
    },
  })
  const limit = v.limit === undefined ? undefined : Number(v.limit)
  if (
    (v.limit !== undefined && (!/^[1-9]\d*$/.test(v.limit) || !Number.isSafeInteger(limit))) ||
    (v.review !== undefined && (v.limit !== undefined || v.cursor !== undefined))
  )
    throw Error(relationsHelp)
  const id = v.session ?? 'main',
    signal = new AbortController().signal
  return withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    const data =
      v.review !== undefined
        ? await ws.relations.review(id, v.birth, v.review, signal)
        : await ws.relations.page(id, { birth: v.birth, cursor: v.cursor, limit }, signal)
    if (v.json) return console.log(JSON.stringify(data))
    if (v.review !== undefined) {
      console.log('審閱 ' + data.jobId + ' · ' + data.status)
      if (data.result !== undefined) console.log(data.result)
      if (data.code) console.log(data.code)
      return
    }
    console.log('會話 ' + data.sessionId + ' · ' + data.birth)
    if (data.source?.kind === 'unavailable') console.log('來源會話無法核對')
    else if (data.source) console.log('來源 ' + data.source.sessionId + ' · ' + data.source.sourceAnchor)
    for (const row of data.rows)
      console.log(
        row.kind === 'fork'
          ? '分支 ' + row.sessionId + ' · ' + (row.title ?? row.sourceAnchor)
          : '審閱 ' + row.jobId + ' · ' + row.status,
      )
    if (!data.total) console.log('沒有已核對的直接分支或委派審閱')
    if (data.incomplete) console.log('有紀錄未能核對，清單可能不完整。')
    if (data.nextCursor) console.log('下一頁 --cursor ' + data.nextCursor)
  })
}
