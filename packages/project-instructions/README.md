# @ih-neo/project-instructions

從明確提供的資料來源挑選工作區指引。呼叫者決定來源是工作樹或固定 Git revision，並提供有版本的 UTF-8 分頁。套件負責候選檔名、路徑範圍、預算與可觀測狀態。

```js
import { discoverGuides, guideMetadata } from '@ih-neo/project-instructions'

const chain = await discoverGuides(source, [{ path: 'src/main.ts' }], {
  signal: controller.signal,
  maxBytes: 32768,
})
console.log(guideMetadata(chain))
```

`source.read(path, offset, maxBytes, expectedVersion, signal)` 回傳一頁含文字、原檔大小、版本與下一個位移的資料，檔案不存在時回傳 `undefined`。來源可提供 `existing(paths, signal)` 一次核對多個名稱。每層優先順序為 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`。完整空白檔案會讓查找繼續。可用狀態包括完整、截短、略過與無法讀取。`guideMetadata` 只輸出來源和讀取量。

[Neo 的接入方式與上游依據](../../docs/project-instructions.md)
