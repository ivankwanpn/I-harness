# @ih-neo/media

從已授權的本機錄影取得影片資訊、指定秒數內的 PNG 和 WAV，或手選 PNG 預覽。Node 24 ESM，無執行期套件依賴。開發入口為 `src/index.ts`，發行入口為 `dist/index.js` 和 `dist/index.d.ts`。

## 在 Chromium 讀取本機影片片段

主機取得使用者同意後，傳入本機 MP4／WebM 的 `Blob` 或 `File`。每個工廠都應建立全新物件。只讀影格可省略 `audioContext`，只讀音訊可省略 `canvas`。

```ts
import { openChromiumVideo } from '@ih-neo/media'

declare const source: Blob
declare const signal: AbortSignal
declare const includeAudio: boolean // 主機已核對音訊請求與授權

const video = await openChromiumVideo(source, {
  video: () => document.createElement('video'),
  canvas: () => document.createElement('canvas'),
  audioContext: (sampleRate) => new OfflineAudioContext(1, 1, sampleRate),
}, signal)
try {
  const { durationSeconds, width, height, sourceFps, hasAudio } = video.info
  // 假設影片至少有 3 秒。這次取 1、1.5、2、2.5 秒的畫面。
  const { frames, audio } = await video.read({
    startSeconds: 1, endSeconds: 3,
    frames: { fps: 2, size: { width: 768, height: 432 } },
    audio: includeAudio,
  }, signal)
  // frames 為 { timestampSeconds, file }[]，audio 存在時為 { startSeconds, file }。
  // 同一實例可再讀其他區間，順序不限。
} finally {
  video.close()
}
```

- 公開型別為 `VideoSession`、`VideoInfo`、`VideoRequest` 和 `VideoSegment`。只取資訊讀 `video.info` 即可。來源時長、寬高由 Chromium 提供。MP4 依視訊軌的 `mdhd` 和 `stts` 計算平均幀率，WebM 使用 `DefaultDuration`。遇到多條視訊軌或缺乏可靠資料時 `sourceFps` 為 `null`。無法確認音軌時 `hasAudio` 為 `null`，主機應保留未知狀態。
- `read(request, signal?)` 取 `[startSeconds, min(endSeconds, durationSeconds))`。時間從來源起點算起，允許小數。傳 `frames: {}` 預設每秒取一張，傳正數 `fps` 可改變取樣頻率。每張的 `timestampSeconds` 是 `startSeconds + i / fps`，保留秒數精度，嚴格遞增。實際像素由 Chromium 在該位置顯示的影格決定，相鄰位置可能顯示同一張畫面。
- `frames.crop` 為 `{ x, y, width, height }`，以原畫面左上角為原點，使用範圍內的整數像素。先裁切再縮放到 `frames.size` 的 `{ width, height }`。預設保留原畫面或裁切後尺寸。每張回傳本機 PNG `File`。
- 只有 `audio: true` 會啟動音訊解碼。可省略 `frames` 單取音訊，此時 `frames` 回傳空陣列。確認沒有音軌時，圖音合取只回傳畫面，單取音訊會拋出 `NO_AUDIO`。未知音軌仍嘗試解碼，無法解碼時整次讀取失敗。實際靜音的音軌仍可輸出 WAV。
- 音訊從請求起點取到區間或音軌結尾，按實際取樣率選取區間內的樣本，等權混合聲道成單聲道 PCM16 WAV `File`。工廠收到的建議取樣率為 24,000 Hz，也可回傳 `new AudioContext({ sampleRate })`。請求或可用音訊短於 12.5 毫秒會拋出 `AUDIO_TOO_SHORT`。此路徑以 Web Audio 解出的第一個樣本對應影片零秒，適用於同步起始的素材，無法另選音軌或校正特殊剪輯的軌道偏移。

### 片段限制與釋放

- 同一時間只能執行一次 `read`。取消單次讀取後可重試。開啟、每張影格及一次音訊處理各限 15 秒。逾時、取消開啟時的信號或呼叫 `close()` 會關閉實例並撤銷本機網址。取消時停止檔案串流、清理畫布和監聽，關閉可關閉的音訊環境。Chromium 已接手的原生解碼可能稍後才結束，套件會丟棄遲到結果。
- 來源與目標畫面每邊最多 8,192 像素，共 16,777,216 像素。每次最多 2,048 張，單張 PNG 最多 50 MiB，WAV 最多 32 MiB，整批原始輸出最多 64 MiB。超限拋出 `LIMIT_EXCEEDED`，不截斷張數。可改讀較短區間或降低輸出尺寸。
- 開啟時只探測容器與 Chromium 中繼資料。軌道探測最多讀取 2,048 個區塊，每次最多 1 MiB。讀音訊時 Web Audio 需要完整來源，每次重新解碼，這條路徑限制來源為 256 MiB。主機仍須限制來源時長與解碼所需記憶體。實際支援的編碼依 Chromium 而定。
- 主機負責映射模型協議、錯誤訊息、編碼及累計傳輸大小，套件只交付本機檔案。對接 [OpenAI 影片指南的用戶端流程](https://developers.openai.com/api/docs/guides/tools-video-understanding) 時，主機保留原請求的 `compression` 與識別碼。缺少必需的中繼資料或無法完成讀取時，由主機回覆簡短原因，避免帶入本機路徑。

## 選取影格

```ts
import { frameTimes, openMedia, type MediaDecoder } from '@ih-neo/media'

declare const recording: Blob
declare const decoder: MediaDecoder
declare const signal: AbortSignal

const media = await openMedia(recording, decoder, signal)
try {
  const { info } = media
  if (info.kind === 'video') {
    const first = await media.frames({ atMs: 0 })
    const endMs = Math.min(info.durationMs, 3000)
    const range = { startMs: 0, endMs, count: Math.min(3, endMs) }
    const positions = frameTimes(info.durationMs, range)
    const previews = await media.frames(range)
    // 每筆 { atMs, file } 的 file 是本機 PNG File，可用 file.arrayBuffer() 讀取。
  }
} finally {
  media.close()
}
```

- `openMedia(source, decoder, signal?)` 接受非空的本機 `Blob` 或 `File`。回傳的 `info` 為 `{ kind: 'audio', durationMs }` 或 `{ kind: 'video', durationMs, width, height }`。開啟時不取圖。
- `frameTimes(durationMs, selection)` 只計算位置。全部時間用整數毫秒。`{ atMs }` 可選 `0 ≤ atMs < durationMs`。`{ startMs, endMs, count }` 在 `[startMs, endMs)` 從起點等距取樣，向下取整。例如 2,000 到 3,000 毫秒取 3 張會得到 2,000、2,333、2,666。區間須在錄影內，張數為 1 到 10 且不能超過區間毫秒數。區間只選取影格，不輸出剪輯影片。
- `media.frames(selection, signal?)` 依次解碼，整批成功才回傳。`atMs` 是請求位置，實際顯示的畫面由解碼器決定。每邊最多 8,192 像素，總像素最多 16,777,216，PNG 每張最多 10 MiB、整批最多 20 MiB。套件核對 PNG 簽名、區塊邊界、尺寸、影像資料及結尾。主機仍需完整解碼驗證。
- 同一時間只接受一批。取消 `frames` 可重新選取。取消開啟時傳入的信號或呼叫 `close()` 會終止本次開啟，重複關閉安全。探測及每張擷取各限 15 秒，逾時關閉。換檔前先關閉舊實例，丟棄舊預覽，重新開啟會再次探測。

## 主機提供解碼器

有 Chromium 的主機可在持有本機檔案的環境注入兩個工廠。每次回傳全新、未掛上畫面的元素。

```ts
import { createChromiumDecoder, openMedia } from '@ih-neo/media'

declare const file: File
const decoder = createChromiumDecoder({
  video: () => document.createElement('video'),
  canvas: () => document.createElement('canvas'),
})
const media = await openMedia(file, decoder)
try {
  if (media.info.kind === 'video') {
    const [preview] = await media.frames({ atMs: 0 })
    // 交給主機顯示並等待使用者確認。
  }
} finally {
  media.close()
}
```

此解碼器從檔頭辨識 WebM、MP4、Ogg、WAV、FLAC 或 MP3，實際支援依 Chromium 的編解碼器而定。它只建立本機 `blob:` 網址，依 `loadedmetadata` 和 `seeked` 事件取樣。遇到未寫時長的 WebM 會嘗試定位結尾。關閉時卸載影片並撤銷網址。

純 Node 24 主機可傳入自己的 `MediaDecoder`。這是接收 `(source: Blob, lifetime: AbortSignal)` 的非同步函式，每次開啟回傳獨立的 `{ info, frame? }`。影片的 `frame(atMs, signal)` 回傳 `Promise<Uint8Array | Blob>`，內容為該位置的單張 PNG。解碼器應停止已取消的工作，在 `lifetime` 中止時釋放所持資源。套件不搜尋或啟動外部程式，Node 本身需由主機提供解碼能力。

## 權限與草稿

主機只傳入使用者授權的本機普通檔內容，負責來源大小、離線隔離、解碼器信任與資源限制。套件不開啟路徑或遠端網址，不上傳、不呼叫模型，也不存取草稿。預覽檔名為 `frame-<毫秒>ms.png`，不含來源檔名。

主機先讓使用者檢視並明確確認，重新核對目前會話和選取後，只把確認的 `File[]` 送入既有圖片檢查與追加流程（Desktop 的 `inspectFiles` 和 `addToImageDraft`），保留原文字和其他圖片。拒絕、取消或驗證失敗時放棄預覽，不更新草稿。已交給主機的檔案由主機管理。

`MediaError.code` 區分 `INVALID_SOURCE`、`DECODER_UNAVAILABLE`、`DECODE_FAILED`、`INVALID_METADATA`、`INVALID_SELECTION`、`NO_VIDEO`、`NO_AUDIO`、`AUDIO_TOO_SHORT`、`INVALID_PNG`、`LIMIT_EXCEEDED`、`BUSY`、`CANCELLED`、`TIMEOUT` 和 `CLOSED`。

## 參考實作

- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` 的 `packages/experimental/client-ui-voice-input/src/client/audio.ts` 使用 Web Audio 解碼及單聲道 PCM16 WAV 封裝。這裡只讀已授權的影片內容。
- ZCode `82a618d43999f50b22115cfba5d602ec2c6b9e8b` 的 `packages/desktop/scripts/browser-webm-recording-smoke.mjs`（68–105 行）處理 WebM 時長與定位，`packages/ui/src/components/ai-elements/prompt-input-actions.tsx`（62–93 行）以畫布產生 PNG 並釋放資源。
- Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2` 的 `apps/p4/plugins/files/media-viewer.tsx`（31–75 行）分開音訊、影片及載入失敗。這裡由主機提供本機內容。
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` 的 `packages/experimental/im/src/media-source.ts`（250–283 行）將取消與逾時納入同一個等待流程，結束時移除監聽。
