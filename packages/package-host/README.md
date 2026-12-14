# @ih-neo/package-host

主機選擇要使用的本機服務。每個服務宣告 ID、相依服務和掛載函式。首次 `mount` 才啟動，同一個 host 內的並行請求共享實體。

```js
import { createPackageHost } from '@ih-neo/package-host'

const host = createPackageHost([
  { id: 'label', mount: () => '來源' },
  { id: 'format', requires: ['label'], mount: scope => text => scope.get('label') + ' ' + text },
])
try {
  const format = await host.mount('format')
  console.log(format('README.md'))
} finally {
  await host.close()
}
```

掛載時用 `scope.onDispose` 登記自己取得的資源，並將 `scope.signal` 傳給可取消的啟動操作。單獨卸載仍有使用者的服務會回 `PACKAGE_IN_USE`。整個 host 關閉時，先排空使用方，再釋放供應方。清理失敗時保留原始錯誤，重試會繼續未完成的釋放。
