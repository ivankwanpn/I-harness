// One synthetic answer, a number of different file readers. Only this
// temporary workbench's own webContents receives keyboard or pointer events.
const {app, nativeImage, dialog} = require('electron')
const {pathToFileURL} = require('node:url')
const {setTimeout:delay} = require('node:timers/promises')
const path = require('node:path')
const fs = require('node:fs/promises')
const assert = require('node:assert/strict')
const dir=process.env.IH_NEO_QA_FOLDER
const repo=process.env.IH_NEO_QA_SOURCE
const mode=process.env.IH_NEO_QA_MODE
const phase=process.env.IH_NEO_QA_PHASE || 'verified'
const cfg=process.env.IH_CONFIG_DIR
const sessionId='ux-documents'
const source=relative=>import(pathToFileURL(path.join(repo,relative)))
const captures=[],issues=[],warnings=[]
const remote=[]
const question='生成一份四月結帳報告和五月交接清單，附上明細與圖表。'
const draft='交接前要補回哪兩張單？'
const composer='.neo-work-area textarea.composer-input'
let peer, sample

async function exercise(win) {
  const wc=win.webContents
  const ui=async(fn,...args)=>{
    try { return await wc.executeJavaScript('('+fn+')(...'+JSON.stringify(args)+')') }
    catch(error){ throw Error(phase+' · '+String(fn).slice(0,200)+' · '+error.message) }
  }
  const wait=async (what,test)=>{
    const end=Date.now()+12000
    do {
      if (issues.length) throw Error(issues.join('\n'))
      const result=await test()
      if (result)return result
      await delay(50)
    }while(Date.now()<end)
    throw Error('Missing '+what)
  }
  const frame=()=>ui(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))
  const ready=(what,test,...args)=>wait(what,()=>ui(test,...args))
  const key=async(key,ctrlKey=false,shiftKey=false)=>{
    await ui((key,ctrlKey,shiftKey)=>{
      const el=document.activeElement
      const target=el.contentDocument?.activeElement??el
      const Event=target.ownerDocument.defaultView.KeyboardEvent
      target.dispatchEvent(new Event('keydown',{key,code:key.length===1?'Key'+key.toUpperCase():key,
        ctrlKey,shiftKey,bubbles:true,cancelable:true}))
    },key,ctrlKey,shiftKey)
    await frame()
  }
  const click=async(sel,label='')=>{
    await ready('click '+(label||sel),(s,name)=>{
      const btn=[...document.querySelectorAll(s)].find(b=>b.getClientRects().length&&!b.disabled&&
        (!name||b.textContent.trim()===name||b.ariaLabel===name))
      if(!btn)return false
      btn.focus()
      btn.click()
      return true
    },sel,label)
    await frame()
  }
  const edit=async(s,text)=>{
    await ui((s,text)=>{
      const el=document.querySelector(s)
      el.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,text)
      el.dispatchEvent(new Event('input',{bubbles:true}))
    },s,text)
    await frame()
  }
  const capture=async name=>{
    await frame()
    const rect=await ui(()=>{
      const pane=document.querySelector('.neo-file-document')
      const bar=pane.querySelector('.neo-file-navigation')
      const area=pane.getBoundingClientRect()
      const draft=document.querySelector('.session-composer .composer-input')
      return {w:innerWidth,h:innerHeight,previewWidth:Math.round(area.width),visible:area.right<=innerWidth+1,
        topOver:bar.scrollWidth-bar.clientWidth,over:document.documentElement.scrollWidth-innerWidth,
        draft:draft?.value,active:document.querySelector('.neo-side-tabs [aria-selected=true]')?.title}
    })
    assert(rect.topOver<=1&&rect.over<=1&&rect.visible,JSON.stringify(rect))
    assert.equal(rect.draft,draft)
    delete rect.draft
    captures.push({name,...rect})
    await fs.writeFile(path.join(dir,name+'.png'),(await wc.capturePage()).toPNG())
  }
  const link=name=>click('.timeline-assistant a',name)
  const report=()=>ready('complete formatted HTML report',()=>{
    const iframe=document.querySelector('iframe.neo-report')
    const doc=iframe?.contentDocument
    if(!doc?.getElementById('handoff')||!doc.querySelector('h1'))return
    return {heading:doc.querySelector('h1').textContent,style:getComputedStyle(doc.body).backgroundColor,
      scripts:doc.querySelectorAll('script').length,roles:iframe.sandbox.value,
      hiddenOmitted:!doc.body.textContent.includes('未採用的數字') && !doc.querySelector('aside'),
      viewport:Math.round(iframe.getBoundingClientRect().height),items:doc.querySelectorAll('tbody tr').length}
  })
  const md=()=>ready('formatted Markdown table',()=>document.querySelector('.neo-reading-markdown table tbody')?.rows.length===2)
  const pdf=page=>ready('PDF page '+page,p=>{
    const layer=document.querySelector('.neo-pdf-viewport canvas:not([hidden])')
    if(!layer||document.querySelector('.neo-pdf-controls input')?.value!==p||!layer.height)return
    const ctx=layer.getContext('2d')
    let color=0
    const data=ctx.getImageData(0,0,layer.width,layer.height).data
    for(let i=0;i<data.length;i+=64)if(data[i+1]>data[i]+12)color++
    return color>300&&{page:p,width:layer.width,height:layer.height,colored:color}
  },String(page))
  win.setContentSize(1590,885)
  await ready('main input',s=>!!document.querySelector(s+':enabled'),composer)
  await ui(()=>localStorage.setItem('neo-tool-width','730'))
  const version=await ui(async()=> (await window.neo.request('bootstrap')).build)
  if (phase === 'reopened') {
    await md()
    await ready('draft after relaunch',(s,text)=>document.querySelector(s)?.value===text,composer,draft)
    await ready('embedded picture after relaunch',()=>document.querySelector('.neo-reading-markdown img:not([hidden])')?.naturalWidth===920)
    await capture('reopened')
    await click('.neo-side-tabs [role=tab]',sample.report.split('/').at(-1))
    const again=await report()
    await ready('report correctly decoded on relaunch',()=>document.querySelector('.neo-report')?.contentDocument
      ?.querySelector('a [data-inline-image] img:not([hidden])')?.naturalWidth===920)
    assert.equal(again.heading,'四月結帳與交接')
    assert.equal(peer.calls.length,0)
    assert.deepEqual(issues,[])
    assert.deepEqual(remote,[])
    assert(await sample.verify())
    return {mode,version,phase,captures,restoredReport:true,restoredDraft:true,
      modelRequests:peer.calls.length,remoteRequests:remote.length,originalsUnchanged:true}
  }
  await edit(composer,question)
  await click('.session-composer [data-action=composer-primary][type=submit]')
  await ready('answer links',()=>document.querySelectorAll('.timeline-assistant a').length===5&&
    !!document.querySelector('[data-action=composer-primary][type=submit]'))
  await edit(composer,draft)
  assert.equal(peer.calls.length,1)
  await ready('absolute path hint',target=>[...document.querySelectorAll('.timeline-assistant a')].some(a=>
    a.title.replaceAll('\\','/')===target&&a.dataset.workspaceLink==='file'),sample.absolute)
  await link('四月結帳與交接報告')
  const doc=await report()
  assert.equal(doc.style,'rgb(16, 29, 35)')
  assert.equal(doc.heading,'四月結帳與交接')
  assert.equal(doc.items,3)
  assert(doc.viewport>450)
  assert.equal(doc.scripts,0)
  assert(doc.hiddenOmitted)
  assert.equal(doc.roles,'allow-same-origin')
  assert.equal(await ui(()=>!!document.querySelector('.neo-file-navigator')),false)
  await ready('local HTML picture',()=>document.querySelector('.neo-report')?.contentDocument
    ?.querySelector('a [data-inline-image] img:not([hidden])')?.naturalWidth===920)
  await ready('local stylesheet shown',()=>{
    const doc=document.querySelector('.neo-report')?.contentDocument
    return doc?.defaultView.getComputedStyle(doc.querySelector('header')).borderLeftWidth==='3px'
  })
  await capture('report')
  // This selection lives inside the static document. The action belongs to
  // the containing conversation, without sending the selected text.
  await ui(()=>{
    const doc=document.querySelector('iframe.neo-report').contentDocument
    const line=doc.querySelector('main>p')
    const range=doc.createRange()
    range.selectNodeContents(line)
    const sel=doc.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    const r=range.getClientRects()[0]
    line.dispatchEvent(new doc.defaultView.MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
      clientX:r.left+12,clientY:r.top+3}))
  })
  await ready('reading selection context',()=>document.querySelector('.neo-row-menu')?.innerText.includes('引用至草稿'))
  await capture('report-quote')
  await click('.neo-row-menu button','引用至草稿')
  await ready('reading quote in same composer',()=>document.querySelector('.neo-reference-open')?.title.includes('四月 結帳.html')&&
    !!document.querySelector('.neo-reference-strip .neo-reference-remove'))
  assert.equal(await ui(s=>document.querySelector(s).value,composer),draft)
  await click('.neo-reference-remove')
  await click('.neo-pane-expand')
  const width=await ready('enlarged reading pane',()=>document.querySelector('.neo-report')?.offsetWidth>1100&&
    document.querySelector('.neo-report').offsetWidth)
  await capture('report-wide')
  await click('.neo-pane-expand')
  await ready('back to normal size',()=>document.querySelector('.neo-report')?.offsetWidth<800)
  const menu=await ui(()=>{
    const a=document.querySelector('.timeline-assistant a')
    a.focus()
    a.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}))
    return true
  })
  const actions=await ready('file link context menu',()=>{
    const items=[...document.querySelectorAll('.neo-row-menu [role=menuitem]')].map(n=>n.textContent.trim())
    return items.length&&items
  })
  assert(menu&&actions.includes('用預設程式開啟')&&actions.includes('在檔案總管中顯示'))
  await capture('link-menu')
  await key('Escape')
  await ui(()=>{
    const doc=document.querySelector('iframe.neo-report').contentDocument
    doc.querySelectorAll('nav a')[1].click()
  })
  const offset=await ready('report section visible',()=>{
    const doc=document.querySelector('iframe.neo-report').contentDocument
    return doc.querySelector('#handoff').getBoundingClientRect().bottom<doc.defaultView.innerHeight&&doc.scrollingElement.scrollTop
  })
  await capture('report-section')
  await ui(()=>document.querySelector('iframe.neo-report').contentDocument.querySelector('a [data-inline-image] img').click())
  await md()
  await ready('local Markdown image',()=>document.querySelector('.neo-reading-markdown img:not([hidden])')?.naturalWidth===920)
  await capture('markdown')
  await click('.neo-reading-markdown a [data-inline-image] img')
  await ready('quoted multiline CSV cells',()=>{
    const table=document.querySelector('table.neo-table-preview')
    return table?.rows.length===4&&table.rows[1].cells[0].textContent==='00085'&&
      table.rows[1].cells[2].textContent==='14,800'&&table.rows[2].cells[4].textContent==='五月一日\n已核實收件'
  })
  await capture('table')
  await click('.neo-file-preview [aria-label="搜尋本檔"]')
  await edit('.neo-file-find input','兩張折讓單')
  await ready('table hit',()=>document.querySelector('.neo-file-find [role=status]')?.textContent==='1 / 1')
  await key('Escape')
  await click('.neo-side-tabs [role=tab]','交接.md')
  await md()
  await click('.neo-reading-markdown a','核對流程')
  await ready('SVG as an image',()=>document.querySelector('.neo-image-viewport img:not([hidden])')?.naturalWidth===640)
  await capture('vector')
  await click('.neo-preview-mode')
  await ready('SVG as source',()=>document.querySelector('.neo-file-preview pre code')?.textContent.startsWith('<svg'))
  await click('.neo-side-tabs [role=tab]','交接.md')
  await md()
  await click('.neo-reading-markdown a','上層文字記錄')
  await ready('line in parent file',()=>document.querySelector('pre mark.neo-file-focus')?.textContent.includes('April closes'))
  await capture('relative-link')
  await click('.neo-side-tabs [role=tab]',sample.report.split('/').at(-1))
  await report()
  await ready('returned report picture visible',()=>document.querySelector('.neo-report')?.contentDocument
    ?.querySelector('a [data-inline-image] img:not([hidden])')?.naturalWidth===920)
  await frame()
  const after=await ui(()=>document.querySelector('iframe.neo-report').contentDocument.scrollingElement.scrollTop)
  assert(Math.abs(offset-after)<=2,JSON.stringify({offset,after}))
  await ui(()=>document.querySelector('iframe.neo-report').contentDocument.querySelector('#handoff + p + p a').focus({preventScroll:true}))
  await key('f',true)
  await ready('Ctrl+F from report',()=>document.activeElement.matches('.neo-file-find input'))
  await edit('.neo-file-find input','需跟進')
  await ready('rendered match',()=>document.querySelector('.neo-file-find [role=status]')?.textContent==='1 / 1')
  await capture('report-find')
  await key('Escape')
  await click('.neo-preview-mode')
  await ready('exact HTML source',bytes=>{
    const text=document.querySelector('.neo-file-preview pre code')?.textContent
    return text&&new TextEncoder().encode(text).length===bytes&&text.endsWith('</html>')
  },sample.bytes)
  await capture('report-source')
  await click('.neo-preview-mode')
  await report()
  await ui(()=>[...document.querySelector('.neo-report').contentDocument.querySelectorAll('main p a')]
    .find(a=>a.textContent==='PDF 第二頁').click())
  await pdf(2)
  await link('PDF 月結摘要')
  const page1=await pdf(1)
  const textLayer=await ready('PDF selectable text',()=>{
    const page=document.querySelector('.neo-pdf-viewport')
    const spans=[...page.querySelectorAll('.neo-pdf-text span')]
    const row=spans.find(s=>s.textContent.includes('Income by activity'))
    if (!row) return
    const line=row.getBoundingClientRect(), canvas=page.querySelector('canvas').getBoundingClientRect()
    return {count:spans.length, chinese:spans.some(s=>s.textContent.includes('四月結帳摘要')),
      x:(line.x-canvas.x)/canvas.width,y:(line.y-canvas.y)/canvas.height,
      extent:line.height/canvas.height}
  })
  assert(textLayer.chinese && Math.abs(textLayer.x-30/480)<0.015 &&
    Math.abs(textLayer.y-130/590)<0.025 && textLayer.extent>0.02 && textLayer.extent<0.055,JSON.stringify(textLayer))
  await capture('pdf')
  await ui(()=>document.querySelector('.neo-pdf-viewport').focus())
  await key('f',true)
  await ready('find visible PDF text',()=>document.activeElement.matches('.neo-pdf-reader .neo-file-find input'))
  await edit('.neo-pdf-reader .neo-file-find input','四月結帳')
  await ready('PDF text highlighted',()=>document.querySelector('.neo-pdf-reader .neo-file-find [role=status]')?.textContent==='1 / 1'&&
    CSS.highlights.get('neo-pdf-match')?.size===1)
  await capture('pdf-find')
  await key('Escape')
  assert.equal(await ui(()=>{
    const row=[...document.querySelectorAll('.neo-pdf-text span')].find(s=>s.textContent.includes('Income by activity'))
    const selection=document.getSelection()
    selection.setBaseAndExtent(row.firstChild,0,row.firstChild,row.firstChild.textContent.length)
    return selection.toString()
  }),'Income by activity')
  await click('.neo-pdf-selection .neo-selection-add')
  await ready('PDF quote with page',()=>document.querySelector('.neo-reference-open')?.title.includes('第 1 頁'))
  await capture('pdf-quote')
  await click('.neo-reference-remove')
  await click('.neo-pdf-controls button','下一頁')
  const page2=await pdf(2)
  await click('.neo-pdf-controls button','放大')
  await ready('zoomed PDF',width=>document.querySelector('.neo-pdf-viewport canvas:not([hidden])')?.width>width,page2.width)
  await capture('pdf-zoom')
  await link('每月金額圖表')
  await ready('uploaded bytes decode',()=>document.querySelector('.neo-image-viewport img:not([hidden])')?.naturalWidth===920)
  await capture('image')
  await click('.neo-image-controls button','原始大小')
  await ready('image actual pixels',()=>Math.round(document.querySelector('.neo-image-viewport img').getBoundingClientRect().width)===920)
  await click('.neo-side-tabs [role=tab]','附件.pdf')
  const restoredPage=await pdf(2)
  assert(restoredPage.width>page2.width)
  await click('.neo-side-tabs [role=tab]','圖表.png')
  await ready('restored actual pixels',()=>Math.round(document.querySelector('.neo-image-viewport img:not([hidden])')?.getBoundingClientRect().width)===920)
  await click('.timeline-assistant code[data-workspace-link]','報表/格式不符.png')
  await ready('wrong format response',()=>document.querySelector('.neo-file-preview [role=alert]')?.textContent.includes('檔案內容與格式'))
  await capture('invalid-image')
  await link('四月結帳與交接報告')
  await report()
  win.setContentSize(765,583)
  await delay(170)
  await capture('report-narrow')
  win.setContentSize(1220,760)
  const filename=path.join(dir,'books',sample.report)
  const away=filename+'.away'
  assert.equal(await fs.realpath(filename),filename)
  assert.equal(path.dirname(path.dirname(path.dirname(filename))),dir)
  await fs.rename(filename,away)
  try{
    await click('.neo-file-preview [aria-label="重新讀取檔案"]')
    await ready('missing report keeps original view',()=>document.querySelector('.neo-file-preview [role=alert]')?.
      textContent.includes('上次讀取')&&!!document.querySelector('.neo-report')?.contentDocument?.querySelector('h1'))
    await capture('report-moved')
  }finally{
    await fs.rename(away,filename)
  }
  await click('.neo-file-preview [aria-label="重新讀取檔案"]')
  await ready('reloaded report',()=>!document.querySelector('.neo-file-preview [role=alert],.neo-file-preview [role=status]'))
  await report()
  let picked=0
  const nativePicker=dialog.showOpenDialog
  try{
    dialog.showOpenDialog=async (owner,opts)=>{
      assert.equal(owner,win)
      assert.equal(opts.defaultPath,path.join(dir,'books'))
      picked++
      return {canceled:false,filePaths:[path.join(dir,'books','報表','交接.md')]}
    }
    assert.notEqual(dialog.showOpenDialog,nativePicker)
    await ui(s=>document.querySelector(s).focus(),composer)
    await key('o',true)
    await md()
    assert.equal(picked,1)
  }finally{dialog.showOpenDialog=nativePicker}
  await capture('file-dialog')
  await ui(s=>document.querySelector(s).focus(),composer)
  await key('p',true)
  await ready('Ctrl+P picker',()=>document.activeElement.matches('.neo-quick-search input'))
  await edit('.neo-quick-search input','"'+path.join(dir,'books','報表','附件.pdf')+'"')
  await ready('exact document match',()=>document.querySelector('.neo-quick-item[aria-selected=true]')?.
    textContent.includes('附件.pdf'))
  await key('Enter')
  await pdf(1)
  const access=[]
  win.setContentSize(660,470)
  for(const [language,zoom,title] of [['zh-Hant',1,'分頁操作'],['zh-Hans',1.25,'标签页操作'],['en',1.5,'Tab actions']]){
    wc.setZoomFactor(zoom)
    await ui(lang=>{
      localStorage.setItem('neo-ui-language-v1',lang)
      window.dispatchEvent(new StorageEvent('storage',{key:'neo-ui-language-v1'}))
    },language)
    await ready('display language',lang=>document.documentElement.lang===lang,language)
    await delay(125)
    await pdf(1)
    await ready('visible PDF text',()=>document.querySelector('.neo-pdf-text')?.textContent.includes('Income by activity'))
    await ui(()=>document.querySelector('.neo-side-tabs [aria-selected=true]').focus())
    await key('F10',false,true)
    await ready('translated keyboard menu',title=>document.querySelector('.neo-row-menu')?.ariaLabel===title,title)
    await key('End')
    const metric=await ui(()=>{
      const panel=document.querySelector('.neo-file-navigation'), reader=document.querySelector('.neo-pdf-controls')
      const menu=document.querySelector('.neo-row-menu')
      const focus=document.activeElement
      const m=menu.getBoundingClientRect(), r=focus.getBoundingClientRect()
      return {locale:document.documentElement.lang, width:innerWidth, height:innerHeight,
        overflow:Math.max(panel.scrollWidth-panel.clientWidth,reader.scrollWidth-reader.clientWidth,menu.scrollWidth-menu.clientWidth),
        inside:m.left>=0&&m.right<=innerWidth+1&&m.top>=0&&m.bottom<=innerHeight+1,
        lastVisible:focus===[...menu.querySelectorAll('button:enabled')].at(-1)&&r.top>=m.top-1&&r.bottom<=m.bottom+1,
        labelled:[...panel.querySelectorAll('button'),...reader.querySelectorAll('button,input'),...menu.querySelectorAll('button')].
          every(el=>el.ariaLabel?.trim()||el.textContent.trim())}
    })
    assert(metric.overflow<=1&&metric.inside&&metric.lastVisible&&metric.labelled,JSON.stringify(metric))
    await capture('menu-'+language)
    await key('Escape')
    await ready('tab focus returned',()=>document.activeElement.matches('.neo-side-tabs [aria-selected=true]'))
    access.push({...metric,zoom,focusReturned:true})
  }
  wc.setZoomFactor(1)
  win.setContentSize(1340,850)
  await ui(()=>{
    localStorage.setItem('neo-ui-language-v1','zh-Hant')
    window.dispatchEvent(new StorageEvent('storage',{key:'neo-ui-language-v1'}))
  })
  await frame()
  await click('.neo-side-tabs [role=tab]','交接.md')
  await md()
  assert(await sample.verify())
  assert.deepEqual(issues,[])
  assert.equal(peer.calls.length,1)
  assert.deepEqual(remote,[])
  return {mode,version,captures,doc,bytes:sample.bytes,actions,offset,after,width,picked,retainedMissing:true,
    pdf:[page1,page2],restoredPage,imageWidth:920,imageScaleRestored:true,wrongFormat:true,originalsUnchanged:true,
    relativeLinks:true,markdownImage:true,reportImage:true,csv:true,svg:true,pdfAnchor:true,localCss:true,
    quotedReport:true,linkedImages:true,pdfText:textLayer,pdfFind:true,pdfQuote:true,access,remoteRequests:remote.length,
    modelRequests:peer.calls.length,passiveRequests:peer.calls.length-1,warnings}
}

async function run() {
  assert.equal(process.cwd(),dir)
  const root=path.join(dir,'books')
  const fixture=await source('audit/workbench-ui/ux-document-samples.mjs')
  assert(['verified','reopened'].includes(phase))
  sample=await fixture.samples(root,nativeImage,phase==='verified')
  const {startLocalModels}=await source('audit/local-model-server.mjs')
  peer=await startLocalModels({
    onError:e=>issues.push(e.message),
    handleTool({body}){
      assert.equal(body.messages.at(-1).content,question)
      return {text:sample.answer}
    },
  })
  await fs.mkdir(cfg,{recursive:true})
  const llm={defaultModel:{provider:'control',model:'book'},providers:{control:{
    protocol:'openai-completions',baseURL:peer.baseUrl,apiKeyEnv:'DOC_TEST',models:[{id:'book'}],
  }}}
  await fs.writeFile(path.join(cfg,'settings.json'),JSON.stringify({llm}),{flag:phase==='verified'?'wx':'w'})
  if (phase==='verified') await fs.writeFile(path.join(cfg,'credentials.json'),JSON.stringify({refs:{DOC_TEST:'local'}}),{flag:'wx'})
  const ready=new Promise(resolve=>app.once('browser-window-created',(_,win)=>{
    win.webContents.session.webRequest.onBeforeRequest({urls:['*://offline.invalid/*']},(details,reply)=>{
      remote.push(details.url)
      reply({ cancel:true })
    })
    win.webContents.on('console-message',(_,entry)=>{
      if(entry.level==='error')issues.push(entry.message.slice(0,240))
      if(entry.level==='warning')warnings.push(entry.message.slice(0,140))
    })
    win.webContents.once('did-finish-load',()=>setImmediate(()=>resolve(win)))
  }))
  require(mode==='portable'?'./src/main.cjs':path.join(repo,'apps/desktop/src/main.cjs'))
  const win=await ready
  try {
    const proof=await exercise(win)
    await fs.writeFile(path.join(dir,phase+'.json'),JSON.stringify(proof,null,2),{flag:'wx'})
  }catch(error){
    const wc=win.webContents
    await fs.writeFile(path.join(dir,'failed.png'),(await wc.capturePage()).toPNG())
    const info=await wc.executeJavaScript('('+(()=>{
      const a=[...document.querySelectorAll('.timeline-assistant a')].map(n=>[n.getAttribute('href'),n.title])
      const state=document.querySelector('.neo-file-preview')?.innerText.slice(0,310)
      const frame=document.querySelector('iframe.neo-report')?.contentDocument?.body?.textContent.slice(0,80)
      return {a,state,frame}
    })+')()').catch(()=>null)
    throw Error(String(error.stack)+'\n'+JSON.stringify({issues,warnings,info}))
  }
}
run().catch(e=>fs.writeFile(path.join(dir,'error.txt'),String(e.stack))).finally(async()=>{
  await peer?.close()
  app.quit()
})
