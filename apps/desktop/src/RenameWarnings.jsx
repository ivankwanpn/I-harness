import React from 'react'

export function RenameWarnings({ receipt }) {
  if (!receipt.warningCodes?.length) return null
  return (
    <ul className="neo-rename-warnings" aria-label="相容性提醒">
      {receipt.warningCodes.includes('exported-name') && (
        <li>這是模組匯出的名稱。請確認所選專案以外的呼叫者是否仍會匯入舊名稱。</li>
      )}
      {receipt.warningCodes.includes('runtime-name') && (
        <li>
          程式執行時讀到的 <code>.name</code> 可能改變。請檢查依賴這個值的行為與測試。
        </li>
      )}
    </ul>
  )
}
