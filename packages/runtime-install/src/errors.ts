const messages = {
  INVALID_REQUEST: '請指定完整的 Node 版本、Linux x64 或 arm64、來源及絕對路徑。',
  INVALID_RELEASE: '官方索引或校驗清單無法唯一確認所選的 Node 與隨附 npm。',
  SOURCE_UNAVAILABLE: '無法從指定的官方來源取得發行資料。',
  INVALID_LOCAL_FILE: '請明確選擇可讀取的一般 Node 發行壓縮檔。',
  TOO_LARGE: '發行資料或解包內容超出大小限制。',
  CONFIRMATION_REQUIRED: '請重新核對計畫並確認完整的 Node 版本。',
  CHECKSUM_MISMATCH: '壓縮檔的 SHA-256 與官方清單不符，已停止安裝。',
  INVALID_DESTINATION: '請在受信任的既有資料夾下選擇新的安裝目錄。',
  DESTINATION_EXISTS: '目標已存在。請用安裝紀錄重新核對，或另選尚不存在的目錄安裝。',
  UNPACK_FAILED: '無法解開已核對的 Node 發行壓縮檔。',
  INVALID_INSTALLATION: 'Node 或隨附 npm 的內容不符或已損壞。請保留原檔，另選新目錄重新安裝。',
  PROBE_FAILED: '主機執行檢查未能確認指定的 Linux Node 與 npm。',
  CLEANUP_FAILED: '未能安全清理本次建立的目錄。請檢查該位置，另選新目錄重新安裝。',
}

export class NodeInstallError extends Error {
  readonly code: keyof typeof messages
  readonly publicMessage: string

  constructor(code: keyof typeof messages) {
    super(messages[code])
    this.name = 'NodeInstallError'
    this.code = code
    this.publicMessage = messages[code]
  }
}

export function fail(code: NodeInstallError['code']): never {
  throw new NodeInstallError(code)
}

export async function checked<T>(
  signal: AbortSignal,
  code: NodeInstallError['code'],
  run: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  try {
    const result = await run()
    signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof NodeInstallError) throw error
    fail(code)
  }
}
