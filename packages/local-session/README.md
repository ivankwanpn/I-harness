# @ih-neo/local-session

在指定工作區組裝會話、模型、工具和持久化。可直接傳入 Neo 的 `TextModel`，也可選擇既有 IH 模型 client。持久化以明確選取的 Gateway 目錄或相容的 `RuntimeServices` 物件接入。

```js
import { localWorkspace, withResource } from '@ih-neo/local-session'

const workspace = await localWorkspace(project, { home, runtime })
await withResource(workspace, async ws => {
  const location = ws.location('demo')
  await withResource(await location.writer(false), async writer => {
    const active = await location.execute(writer, model)
    await withResource(active, async ({ session, submit }) => {
      await submit('one', '讀取專案說明')
      console.log((await session.settled('one')).status)
    })
  })
})
```

已開啟的會話可用 `await location.usage(reader)` 離線查閱模型用量。附屬帳本位於狀態目錄的 `usage/`，其識別包含主要會話的出生紀錄。

## 選取工作區前設定連線

`openLocalSettings({ home, runtime })` 可在尚未選取專案時使用。它不會開啟工作區、掛載會話儲存或建立會話。

```js
import { openLocalSettings, withResource } from '@ih-neo/local-session'

const settings = await openLocalSettings({ home, runtime })
const directory = await withResource(settings, ({ providerSettings }) => providerSettings.list())
```

兩個入口都沿用 `IH_NEO_HOME` 和 `IH_NEO_RUNTIME` 的預設值。相同的狀態根目錄會得到相同的 `storageId`。連線設定檔的位置由 runtime 的 `settings` 服務決定，主機可透過 `providerSettings.list()`、`change()` 和 `discover()` 管理連線。每次開啟都有獨立的 `load`，用完請呼叫 `await settings.close()` 或如上使用 `withResource`。

## 角色與分工

`workspace.teams` 組裝角色選擇、相依任務與獨立的模型工作。以 `models.read()` 取得工作區的 `revision`、`shared` 和 `byRole`。呼叫 `models.save(revision, { role, selection })` 只改一列。`role: null` 指共用預設，`selection: null` 移除該列的指定。新任務先看這次指定，再看角色、共用預設和主會話。明確指定的模型無法核對時，主機要求重新選擇。

在已取得互動授權的桌面回合，模型可以提出 `start_team` 唯讀分工。核准卡會列出收件模型、檔案版本及相依關係。主會話可繼續處理其他工作。結果只傳回原本的主代理，路由或收件回合有變時留在團隊紀錄。手動重試另計工作來源與用量，不會沿用第一次核准來發出新的整合請求。

設定偏好只影響新分工。已經開始的團隊可用 `previewModel` 核對改派範圍，再用 `changeModel` 提交。未派出的任務套用新選擇。執行中的操作由主代理逐項評估，沒有決定時繼續。確認原工作已停止且未產生未決結果，才會交給指定的新模型。中斷後由操作者核對工作狀態再恢復。

### 篩選同一批用量收據

`ws.usageStatistics(signal)` 保持原有全期報表。互動式工作台先呼叫 `ws.openUsageOverview(signal)`，再用同一個讀取函式切換日期、會話或連線。每次重新整理都重新開啟，離開頁面後釋放函式並取消其訊號。讀取不會派送模型工作。

```js
const read = await ws.openUsageOverview(signal)
const week = await read({ period: 7 })
const day = week.days.find(d => d.usage?.cacheMissTokens > 0)
if (day) {
  const daily = await read({ period: 7, date: day.day })
  const entry = daily.highestMisses[0]
  if (entry) {
    const page = await ws.usageRequests(entry.sessionId, {
      filter: { ...daily.filter, timeZone: daily.timeZone },
      receipt: entry.digest,
      expectedVersion: entry.expectedVersion,
      prices: 'configured',
    }, signal)
    console.log(page.rows[0].totals.cacheMiss)
  }
}
```

`period` 支援 7、14、30 或 `'all'`。選填 `sessionId`、`connection: { profile, protocol }` 與 `model`。選取模型時須同時指定連線，`null` 匹配未記錄的欄位。日期以本機收據記錄日為準。已提交但沒有時間的收據仍列入全期合計。

開啟明細時可傳入總覽的 `detailVersion` 作為 `expectedVersion`。收據或本機價目已改變時會回報 `USAGE_SNAPSHOT_CHANGED`，請重新讀取總覽。此版本值只供核對，沒有執行或改寫會話的權限。

第一次建立用 `writer(false)`，續用既有會話先以 `read` 觀察再用 `writer(true)`。主機可在 `toolPackages` 提供已審查的套件。可用工具的描述在 admission 時決定，外掛服務在核準後的首次實際呼叫才掛載。選用 `timeoutMs` 的工具會收到獨立的操作訊號，詳見[期限、收據與恢復](../../docs/foreground-tool-deadlines.md)。

`ws.diagnostics(id)` 從選定工作區的已提交文字會話建立可分享的[診斷報告](../../docs/session-diagnostics.md)。冷讀不開啟 writer，不要求工具或模型執行。

## 註冊會話通知

嵌入程式可在開啟執行時指定受信任的本機回呼與事件。以下沿用前面的 `ws`、`location`、`writer` 和 `model`，只訂閱這個工作區的新完成及失敗事件。

```js
const active = await location.execute(writer, model, {
  notificationHooks: {
    handlers: { notify: (event) => console.log(event.type, event.revision) },
    grants: [{ workspaceId: ws.sessionScope, name: 'notify', events: ['turn/end', 'turn/failed'] }],
  },
})
try {
  await active.submit('one', '整理目前的變更')
  await active.session.settled('one')
} finally {
  await active.close()
}
```

每份執行各自註冊和釋放，重開不補送歷史。主機可在實際顯示或撤回問題與權限卡時，呼叫 `active.hooks.pending(type, visible)`。等待事件須另列入授權。回呼只會收到事件類型、適用時的修訂號及取消訊號，不能藉由回傳值決定核准。受信任的回呼與主機同程序執行，不應載入不明專案腳本。參見 [hooks 合約](../hooks/README.md)。
