// Isolated fixtures with no references to user files or remote services.
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hash } from 'node:crypto'

const money = '四月月結'
const report = '報表/四月 結帳.html'
const handoff = '報表/交接.md'

function sheet() {
  return '<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>四月結帳</title>' +
    '<link rel="stylesheet" href="report.css"><style>' +
    'body{margin:0;background:#101d23;color:#d4e3e5;font:15px/1.85 system-ui,sans-serif}' +
    'main{max-width:720px;padding:clamp(16px,5vw,42px);margin:auto}a{color:#77dfcf;text-underline-offset:4px}' +
    'header{font-size:13px;color:#74d7c9;letter-spacing:.15em}h1{font-size:29px;line-height:1.4;margin:16px 0 8px}' +
    'h2{font-size:21px;border-top:1px solid #35474c;padding-top:1em;margin-top:1.4em}' +
    'nav{display:flex;gap:18px;flex-wrap:wrap}section{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0}' +
    'article{flex:1;min-width:92px;background:#1a3036;padding:14px;border-radius:10px;white-space:nowrap}' +
    'article strong{display:block;font-size:24px;color:#ebf5f3}p{color:#abc6c9}table{border-collapse:collapse;width:100%}' +
    'td,th{padding:9px 6px;border-bottom:1px solid #35474c;text-align:right}td:first-child,th:first-child{text-align:left}' +
    'th{color:#98babd;font-size:13px}small{color:#91b4b8}summary{cursor:pointer}' +
    '</style><body><main id="top"><header>營運筆記　/　04</header>' +
    '<h1>四月結帳與交接</h1><p>四月三十日截數，五月三日完成歸檔。</p>' +
    '<aside hidden>未採用的數字 <a href="removed.html">舊報告</a></aside><section class="old">需跟進</section>' +
    '<script>document.title = "Should stay offline"</script>' +
    '<nav><a href="#review">本月核對</a><a href="#handoff">交接摘要</a><a href="交接.md">交接清單 ↗</a></nav>' +
    '<section><article>已核對<strong>38 筆</strong></article><article>應收款<strong>26,450</strong></article>' +
    '<article>需跟進<strong>2 筆</strong></article></section>' +
    '<h2 id="review">01　分項核對</h2><table><thead><tr><th>項目</th><th>單據</th><th>金額（HKD）</th></tr></thead><tbody>' +
    '<tr><td>門市交易</td><td>20</td><td>14,800</td></tr>' +
    '<tr><td>出貨訂單</td><td>12</td><td>9,200</td></tr>' +
    '<tr><td>服務費用</td><td>6</td><td>2,450</td></tr></tbody></table>' +
    '<details><summary>核對採用的準則</summary><p>同一張收據只記一次。</p></details>' +
    '<h2>02　交易附註</h2>' +
    Array.from({ length: 38 }, (_, i) => '<p>收據 ' + (i + 1) + '　原始數量與對帳紀錄一致。</p>').join('') +
    '<!--' + '分段讀取，保留檔案版本。'.repeat(1270) + '-->' +
    '<h2 id="handoff">03　交接摘要</h2><p>請於五月三日前複核兩張待確認的折讓單。</p>' +
    '<p><a href="./交接.md#手續">查看手續</a>　<a href="#top">回到目錄 ↑</a></p>' +
    '<a href="交接.md"><img src="圖表.png" width="260" alt="月結概覽"></a><small>帳本範例 · 只含測試資料</small>' +
    '<p><a href="附件.pdf#page=2">PDF 第二頁</a></p>' +
    '<img src="https://offline.invalid/month.png" alt="網站圖片"></main></body></html>'
}

// Two independent pages use a Traditional Chinese Type 0 font and a local
// Adobe CMap. Construct the xref from byte offsets, not characters.
function ledgerPdf() {
  const title = value => Buffer.from(value,'utf16le').swap16().toString('hex')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[0,1].map(i => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 590] /Contents ' + (i + 7) +
      ' 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /MSung-Light /Encoding /UniCNS-UCS2-H /DescendantFonts [9 0 R] >>',
    ...['April','May'].map((month, i) => {
      const ops = [
        '0.08 0.21 0.24 rg 0 492 480 98 re f',
        '1 1 1 rg BT /F1 16 Tf 30 554 Td (LEDGER     /     ' + month + '     /     0' + (i+1) + ') Tj ET',
        'BT /F2 26 Tf 30 514 Td <' + title(i ? '五月交接紀錄' : '四月結帳摘要') + '> Tj ET',
        '0.08 0.22 0.25 rg BT /F1 20 Tf 30 443 Td (' + (i ? 'Review dates' : 'Income by activity') + ') Tj ET',
        ...(i ? ['Review credit notes       May 1','Verify receipts               May 2','Archive report               May 3']
          : ['Retail                          14,800','Shipping orders             9,200','Services                        2,450'])
          .map((row,index) => 'BT /F1 15 Tf 30 ' + (390-index*50) + ' Td (' + row + ') Tj ET'),
        '0.3 0.65 0.63 rg 30 256 420 2 re f',
        'BT /F1 16 Tf 30 214 Td (' + (i ? 'Archive on May 3' : 'Total HKD 26,450') + ') Tj ET',
        'BT /F1 11 Tf 30 32 Td (Ledger example     /     ' + (i+1) + ' of 2) Tj ET',
      ].join('\n') + '\n'
      return '<< /Length ' + ops.length + ' >>\nstream\n' + ops + 'endstream'
    }),
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSung-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 4 >> /DW 1000 >>',
  ]
  let output = '%PDF-1.7\n'
  const index = []
  for (let i = 0; i < objects.length; i++) {
    index.push(String(output.length).padStart(10,'0') + ' 00000 n \n')
    output += (i+1) + ' 0 obj\n' + objects[i] + '\nendobj\n'
  }
  const length = objects.length + 1
  return Buffer.from(output + 'xref\n0 ' + length + '\n0000000000 65535 f \n' + index.join('') +
    'trailer\n<< /Root 1 0 R /Size ' + length + ' >>\nstartxref\n' + output.length + '\n%%EOF\n', 'ascii')
}

function diagram(nativeImage) {
  const width=920, height=460
  const pixels = Buffer.alloc(width*height*4)
  const levels = [145,222,189,272,168,125,210,298,231,239,180,320]
  for(let y=0; y<height; y++) for(let x=0; x<width; x++) {
    const i=Math.floor((x-42)/70)
    const bar=i>=0 && i<levels.length && (x-42)%70<47 && y>=395-levels[i] && y<395
    const line=y>=45 && y<=395 && y%70===45 && x>=30 && x<890
    const color = bar ? i===11 ? 0x368ebcff : 0x487d61ff : line ? 0xd9e1dcff : 0xf6f9f7ff
    pixels.writeUInt32LE(((color>>>8)|0xff000000)>>>0,(y*width+x)*4)
  }
  return nativeImage.createFromBitmap(pixels,{width,height}).toPNG()
}

export async function samples(root, nativeImage, write = true) {
  if (write) await fs.mkdir(path.join(root,'報表'))
  const contents={
    [report]:sheet(),
    '報表/report.css':'main > header{border-left:3px solid #77dfcf;padding-left:9px}nav{font-weight:500}section.old{display:none}',
    [handoff]:'# 五月交接清單\n\n請分別核對兩張未結清的折讓單。\n\n' +
      '| 單號 | 金額 | 狀態 |\n|---|---:|---|\n| CR-108 | 480 | 待覆核 |\n| CR-119 | 550 | 待補單 |\n\n' +
      '## 手續\n\n- [x] 對照月結資料\n- [ ] 補回單據\n- [ ] 確認歸檔\n\n' +
      '參考 [月結報告](四月%20結帳.html#review) 與 [上層文字記錄](../README.md#L2)。\n\n' +
      '> 先保留原始帳本，核對完成後才歸檔。\n\n' +
      '[查看明細表](交易.csv) · [核對流程](步驟.svg)\n\n[![每月金額](圖表.png)](交易.csv)\n',
    '報表/交易.csv':'單號,項目,入帳金額,狀態,備註\r\n' +
      '00085,門市交易,"14,800",完成,"四月一日, 首批"\r\n' +
      '00121,出貨訂單,"9,200",完成,"五月一日\n已核實收件"\r\n' +
      '00318,服務費用,"2,450",待複核,"兩張折讓單"\r\n',
    '報表/步驟.svg':'<svg xmlns="http://www.w3.org/2000/svg" width="640" height="200" viewBox="0 0 640 200">' +
      '<rect width="640" height="200" fill="#102a30"/><g font-family="sans-serif" font-size="22" fill="#abf4de">' +
      '<text x="36" y="106">01　核對</text><text x="250" y="106">02　確認</text><text x="467" y="106">03　歸檔</text>' +
      '</g><path d="M166 98h60m159 0h60" stroke="#6bbba8" stroke-width="3"/></svg>',
    '報表/附件.pdf':ledgerPdf(),
    '報表/圖表.png':diagram(nativeImage),
    '報表/格式不符.png':'Not an image\n',
  }
  if (write) for(const [file,value] of Object.entries(contents)) await fs.writeFile(path.join(root,file),value,{flag:'wx'})
  const absolute=path.join(root,report).split(path.sep).join('/')
  const answer='## '+money+'資料\n\n已整理好報告、交接清單和附件。應收款合計 **HKD 26,450**，另有兩筆待跟進。\n\n' +
    '- [四月結帳與交接報告](' +absolute+ ')\n' +
    '- [五月交接清單](報表/交接.md)\n' +
    '- [PDF 月結摘要](' + pathToFileURL(path.join(root,'報表/附件.pdf')).href + '#L1)\n' +
    '- [每月金額圖表](報表/圖表.png:2)\n\n' +
    '需核對第二行時，請開啟 [原始日期](README.md#L2)。\n\n' +
    '未能識別的附件在 ' + String.fromCharCode(96) + '報表/格式不符.png' + String.fromCharCode(96) + '。'
  return {
    answer,report,absolute,bytes:Buffer.byteLength(contents[report]),
    async verify() {
      const names=Object.keys(contents)
      return (await Promise.all(names.map(async file=>hash('sha256',await fs.readFile(path.join(root,file)))===hash('sha256',contents[file])))).every(Boolean)
    },
  }
}
