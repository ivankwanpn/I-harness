// Seed only the isolated profile used by the desktop workflow runner.
// There are 410 real journal admissions and answers, with a same-title
// distractor in a separate conversation in the same folder.
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import assert from 'node:assert/strict'

export async function longHistory(workspace, home, sessionId, check = false) {
  return withResource(await localWorkspace(workspace, { home }), async ws => {
    const location = id => ws.location(id, { workspaceEdits: true })
    const head = log => {
      const revision = openTextEventHistory(log).headRevision
      assert.equal(revision, 1230)
      return { revision, digest: log.records().at(-1).digest }
    }
    if (check)
      return withResource(await location(sessionId).read(), head)
    for (const [id, turns] of [['ux-other', 1], [sessionId, 410]]) {
      await withResource(await location(id).writer(false), async writer => {
        for (let i = 1; i <= turns; i++) {
          const n = String(i).padStart(4, '0')
          const inputId = 'memo-' + n
          const text = '請檢查月結明細，第 ' + n + ' 筆。'
          const answer = id === sessionId
            ? '### 期末備註 ' + n + '\n\n本項佐證記錄已覆核，金額詳見本月帳本。\n\n- 期別 2026\n- 核對完成 ' + n
            : '隔壁對話的記錄，佐證記錄不可出現在此對話。'
          for (const neoTextFact of [
            { type: 'input/admitted', inputId, text, origin: { kind: 'human' } },
            { type: 'turn/start', inputId },
            { type: 'turn/end', inputId, start: i * 3 - 1, answer },
          ]) await writer.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
        }
      })
    }
    return withResource(await location(sessionId).read(), head)
  })
}
