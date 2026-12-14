const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (s) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[s],
  )
const relativeLink = (name) => 'original/' + name.split('/').map(encodeURIComponent).join('/')

/** A standalone, private, offline index of the original records. No session content or secrets are embedded. */
export function renderTransferArchive(r) {
  const entries = r.archiveEntries
    .map(
      (e) =>
        `<tr><th scope="row"><a href="${escape(relativeLink(e.path))}">${escape(e.kind)}</a></th><td>${e.records ?? '—'}</td><td><code>${escape(e.sha256)}</code></td></tr>`,
    )
    .join('')
  const goal = r.archivedRuns
    .map(
      (e) =>
        `<li><a href="${escape(relativeLink(e.file.replaceAll('\\', '/')))}">已完成的目標執行紀錄</a> · ${e.records} 筆。歷史成本與證據仍指向原會話，可開啟原檔。</li>`,
    )
    .join('')
  return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>I-Harness · 會話搬移紀錄</title><style>html{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}body{max-width:66rem;margin:3rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}th,td{padding:.55rem;text-align:left;border-bottom:1px solid #8886}code{font-size:.8em;overflow-wrap:anywhere}a{color:LinkText}p{max-width:52rem}</style><main><h1>${escape(r.sessionId)} 的原始紀錄</h1><p>這份本機封存保留 ${r.records} 筆會話紀錄、${r.inputs} 個已送出的輸入和 ${r.images.length} 個圖片引用。新的 Neo 會話在 <code>${escape(r.target.workspace)}</code>。原檔保留原時間、內容及提交鏈，可獨立核對。</p><p>過去的工具核準及執行證據屬於原工作區。搬移過程不會重新執行工具、模型或自主目標。</p>${goal ? '<ul>' + goal + '</ul>' : ''}<p><a href="transfer.json">查看來源、目的和工作識別碼對照</a></p><table><thead><tr><th>原始資料</th><th>筆數</th><th>檔案 SHA-256</th></tr></thead><tbody>${entries}</tbody></table></main></html>\n`
}
