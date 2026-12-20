const { app } = require('electron')
const fs = require('node:fs/promises')
const assert = require('node:assert/strict')
const captureHighlight = require('./capture-highlight.cjs')
const receipt = process.env.IH_NEO_SOURCE_FLOW
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(read, why, ms = 12000) {
  await fs.appendFile(receipt + '.steps', why + '\n')
  const deadline = Date.now() + ms
  do {
    const value = await read()
    if (value) return value
    await pause(40)
  } while (Date.now() < deadline)
  throw Error('Waiting for ' + why)
}
async function run(win) {
  const wc = win.webContents,
    ui = (code) => wc.executeJavaScript(code)
  async function press(selector, contains) {
    const point = await until(
      () =>
        ui(
          '(async()=>{const b=[...document.querySelectorAll(' +
            JSON.stringify(selector) +
            ')].find(e=>e.offsetWidth&&!e.disabled&&' +
            (contains ? 'e.textContent.includes(' + JSON.stringify(contains) + ')' : 'true') +
            ");if(!b)return;b.scrollIntoView({block:'nearest',inline:'nearest'});await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));if(!b.isConnected)return;const r=b.getBoundingClientRect(),x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+r.height/2);if(b.contains(document.elementFromPoint(x,y)))return {x,y}})()",
        ),
      contains ?? selector,
    )
    wc.sendInputEvent({ ...point, type: 'mouseMove' })
    wc.sendInputEvent({ ...point, type: 'mouseDown', button: 'left', clickCount: 1 })
    wc.sendInputEvent({ ...point, type: 'mouseUp', button: 'left', clickCount: 1 })
  }
  async function textInput(selector, text) {
    await until(
      () => ui('!!document.querySelector(' + JSON.stringify(selector) + ')?.offsetWidth'),
      'visible ' + selector,
    )
    await ui(
      '{const f=document.querySelector(' +
        JSON.stringify(selector) +
        ');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f),"value").set.call(f,' +
        JSON.stringify(text) +
        ');f.dispatchEvent(new Event("input",{bubbles:true}))}',
    )
  }
  const selectedTab = () =>
    ui("document.querySelector('.neo-tool-sidebar [role=tab][aria-selected=true]')?.textContent.trim()")
  const btn = (name) => '[aria-label="' + name + '"]'
  await ui(
    "window.observedSourceClicks=[];document.addEventListener('click',e=>{const b=e.target.closest('button');if(b)window.observedSourceClicks.push((b.ariaLabel||b.textContent).slice(0,90))},true)",
  )
  await until(
    () => ui("document.querySelector('.timeline')?.textContent.includes('later-31')"),
    'latest CLI conversation',
  )
  const draft = '保留在原會話的工作草稿'
  await textInput('.neo-conversation textarea', draft)
  await press('.navigation-rail ' + btn('搜尋會話'))
  await textInput(btn('搜尋對話原文或會話 ID'), '已核對封存費率')
  await press('[data-hit]', '已核對封存費率')
  await until(
    () =>
      ui(
        "document.querySelector('.neo-search-history [data-search-target=true]')?.textContent.includes('已核對封存費率')",
      ),
    'found original assistant message',
  )
  await press('.neo-search-history [data-search-target=true] .neo-timeline-source', '查看本回合來源')
  await until(
    () => ui("document.querySelectorAll('[data-recorded-item]').length===24"),
    'full receipt paged beyond the chat preview',
  )
  const turnTab = await ui(
    "document.querySelector('[data-source-tab] [aria-selected=true]').closest('[data-source-tab]').dataset.sourceTab",
  )
  await press('.neo-recorded-paging button', '下一頁')
  await press('[data-recorded-item]', 'rates.ts:42:')
  await until(
    () =>
      ui(
        "document.querySelector('.neo-recorded-code mark')?.textContent==='costMark' && document.querySelector('.neo-recorded-file header strong')?.textContent.startsWith('rates.ts:42:')",
      ),
    'opened exact workspace hit',
  )
  if (process.env.IH_NEO_RECEIPT_CAPTURE)
    await captureHighlight(win, ui, until, '.neo-recorded-code mark', process.env.IH_NEO_RECEIPT_CAPTURE)
  const stage = '.neo-search-history [data-row-id="work:locate"] button[aria-expanded]'
  await until(
    () => ui('!!document.querySelector(' + JSON.stringify(stage) + ')'),
    'historical work disclosure',
  )
  if (
    await ui('document.querySelector(' + JSON.stringify(stage) + ').getAttribute("aria-expanded")==="false"')
  )
    await press(stage)
  await press('.neo-search-history .neo-timeline-source', '查看這組查閱來源')
  await until(
    () => ui("document.querySelectorAll('[data-recorded-item]').length===2"),
    'only the two read calls in the selected group',
  )
  await press('[data-recorded-item]', 'z-old.ts')
  await until(
    () =>
      ui(
        "document.querySelector('.neo-recorded-file')?.dataset.sourceState==='recorded' && document.querySelector('.neo-recorded-code code')?.textContent.includes('captured original only')",
      ),
    'changed working file preserved exact recorded read',
  )
  assert(await ui("document.querySelector('.neo-recorded-fallback').textContent.includes('FILE_CHANGED')"))
  await press('.neo-recorded-file header button', '開啟工作區現況')
  await until(
    () =>
      ui(
        "document.querySelector('[aria-label=檔案內容]')?.textContent.includes('replacement outside the recorded read')",
      ),
    'explicitly opened current contents in another tab',
  )
  await press('[data-source-tab="' + turnTab + '"] [role=tab]')
  await until(
    () =>
      ui(
        "document.querySelector('[data-recorded-item][aria-current=location]')?.textContent.includes('rates.ts:42:') && document.querySelector('.neo-recorded-code mark')?.textContent==='costMark'",
      ),
    'restored earlier turn and selected hit',
  )
  const loaded = new Promise((resolve) => wc.once('did-finish-load', resolve))
  wc.reload()
  await loaded
  await until(
    () =>
      ui(
        "document.querySelector('[data-recorded-item][aria-current=location]')?.textContent.includes('rates.ts:42:') && document.querySelector('.neo-recorded-code mark')?.textContent==='costMark'",
      ),
    'renderer reload reopened the exact historical receipt',
  )
  // Returning from a recorded file and reloading the same chat must recover
  // its unsent text. Only a different conversation starts with a clean draft.
  assert.equal(await ui('document.querySelector(".neo-conversation textarea").value'), draft)
  assert.equal(await selectedTab(), 'rates.ts:42')
  return {
    historicalAnswer: true,
    groupedReads: 2,
    recordedLine: 42,
    reloadedSameLocation: true,
    archivePreserved: true,
    sameChatDraftPreserved: true,
    turnTab,
  }
}
app.once('browser-window-created', (_event, win) => {
  win.setSkipTaskbar(true)
  win.show = () => win.showInactive()
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', () =>
    setImmediate(async () => {
      try {
        win.setContentSize(1280, 800)
        await fs.writeFile(receipt, JSON.stringify(await run(win)))
      } catch (error) {
        const shown = await win.webContents
          .executeJavaScript(
            "JSON.stringify({clicks:window.observedSourceClicks,tabs:[...document.querySelectorAll('[role=tab]')].map(b=>b.textContent),sources:document.querySelector('.neo-recorded-sources')?.textContent.slice(0,500),rows:[...document.querySelectorAll('.timeline-row')].map(r=>[r.dataset.rowId,...[...r.querySelectorAll('.neo-timeline-source,[aria-expanded]')].map(b=>[b.textContent?.slice(0,45),b.getAttribute('aria-expanded')])])})",
          )
          .catch(() => null)
        await fs.writeFile(receipt + '.error', error.stack + '\n' + shown)
        console.error(error.stack)
        process.exitCode = 1
      } finally {
        app.quit()
      }
    }),
  )
})
require(process.env.IH_NEO_SOURCE_MAIN)
