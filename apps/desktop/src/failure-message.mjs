// Provider and model failure codes with the explanation shown beside them.
// The wording matches the retained displayError map and ui-language, so a
// failed turn reads the same here, in the composer and in older transcripts.
const explanations = {
  AUTH: '供應商拒絕授權。請檢查模型與提供商的憑證。',
  INVALID_API_KEY: '供應商拒絕授權。請檢查模型與提供商的憑證。',
  QUOTA: '供應商額度不足。請查看供應商用量。',
  RATE_LIMIT: '供應商暫時限制請求。請稍後重試。',
  CAPACITY: '所選模型暫時達到容量上限。請稍後重試。',
  CONTEXT_WINDOW_EXCEEDED: '輸入超過模型的上下文上限。請縮短內容或另開會話。',
  INVALID_ARGUMENT: '供應商拒絕這次模型請求。',
  ROUTE_NOT_FOUND: '供應商找不到模型或 API 端點。請核對模型 ID、網址與通訊協定。',
  TIMEOUT: '模型回應逾時。請稍後重試。',
  TRANSPORT: '無法連上模型服務。請檢查網路或供應商端點。',
  PROXY_UNAVAILABLE: '無法啟動代理連線。這次請求尚未送出，請檢查系統代理設定和應用程式安裝。',
  PROXY_REQUEST_FAILED: '透過代理連線時發生錯誤。請檢查網路和系統代理，並先核對已收到的結果再重試。',
  TLS: '無法建立安全的供應商連線。請檢查端點或憑證設定。',
  SERVER: '供應商服務暫時出錯。請稍後重試。',
  MALFORMED_RESPONSE: '模型回傳了無法讀取的內容。請查看診斷資料。',
  EMPTY_RESPONSE: '模型沒有回傳可顯示的回覆。',
  ABORTED: '本次生成已停止。',
  // Local stops that also reach the composer as a fault code.
  REQUEST_BYTES_EXCEEDED: '請縮短輸入或減少附件，再提出新的請求。',
  MODEL_TRUNCATED: '模型輸出遭截斷，這次回答未完成',
  MODEL_RETRY_DECLINED: '重試已停止，先前請求仍可能產生費用。',
  MODEL_RETRY_UNCONFIRMED: '無法核對重試用量，已停止後續請求。',
  MODEL_CONTINUATION_MISMATCH: '模型無法接續這個回合。已保留先前的工作紀錄。',
  MODEL_FAILED: '模型請求未完成。請核對連線與已收到的內容。',
  TOOL_FAILED: '工具沒有傳回完整結果，請先核對原操作。',
}

/** @param {unknown} code @returns {string | undefined} the authored explanation, or undefined for other codes. */
export function failureExplanation(code) {
  return typeof code === 'string' && Object.hasOwn(explanations, code) ? explanations[code] : undefined
}
