import { afterEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { indexReading, readingAnchor, reportFrame, showReport, trackReadingPosition } from '../src/report-document.mjs'
import { loadDocumentImages, loadDocumentStyles } from '../src/document-images.mjs'
import { readReport } from '../src/file-presentation.mjs'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'
import { conversationDrafts } from '../src/composer-recovery.mjs'

let dom
function mount(text) {
  dom = new JSDOM(reportFrame)
  const doc = dom.window.document
  const anchors = showReport(doc,text,true)
  return { doc, root:doc.body, anchors }
}
afterEach(()=>dom?.window.close())

it('keeps the report layout and links without turning the workbench into a live document',()=>{
  const {doc,root,anchors}=mount('<html lang="zh-Hant"><style>th {color:tomato}</style>' +
    '<title>Original title</title><meta name="description" content="A report"></head><body class="report">' +
    '<h1 id="sum">摘要</h1><a href="#sum">回到摘要</a><a href="guide.md">說明</a>' +
    '<table><tr><th>金額</th><td>2,003</td></tr></table>' +
    '<section hidden><p>舊結算</p><a href="old.html">舊報告</a></section>' +
    '<script>console.log("sample")</script><button>send</button><input value="input"></body></html>')
  expect(doc.documentElement.lang).toBe('zh-Hant')
  expect(root.className).toBe('report')
  expect(doc.head.textContent).toContain('color:tomato')
  expect(doc.querySelectorAll('script,iframe,form,input,button,object,link,base')).toHaveLength(0)
  expect(doc.title).toBe('')
  expect(doc.querySelector('meta[http-equiv]').content).toContain("default-src 'none'")
  expect(doc.links).toHaveLength(2)
  expect(doc.links[0].getAttribute('href')).toBe('#')
  expect(anchors.get(doc.links[1])).toBe('guide.md')
  const page=indexReading(root)
  expect(page.text).not.toMatch(/舊結算|舊報告|sample|Original title|tomato/)
  expect(page.text).toContain('2,003')
  expect(readingAnchor(root,'sum').textContent).toBe('摘要')
})
it('keeps a picture link pointed at the authored page and skips CSS-hidden text after applying the local stylesheet',async()=>{
  dom = new JSDOM(reportFrame)
  const doc=dom.window.document, styles=[]
  const links=showReport(doc,'<link rel="stylesheet" href="./theme.css"><section class="old">Earlier values</section>'+
    '<a href="details.md"><img src="chart.png"></a><details><summary>More</summary>Later values</details>',true,styles)
  expect(doc.links).toHaveLength(1)
  expect(links.get(doc.querySelector('img').closest('a'))).toBe('details.md')
  expect(links.get(doc.querySelector('img').closest('[data-inline-image]'))).toBe('chart.png')
  expect(indexReading(doc.body).text).toContain('Earlier values')
  const request=vi.fn(async()=>({source:'workspace',offset:0,totalBytes:18,content:'.old{display:none}',version:'2',path:'doc/theme.css'}))
  await loadDocumentStyles(styles,{file:{path:'doc/test.html',source:'workspace'},bridge:{request},active:()=>true,sessionId:'one'})
  expect(request).toHaveBeenCalledExactlyOnceWith('previewFile',{sessionId:'one',path:'doc/theme.css'})
  const index=indexReading(doc.body)
  expect(index.text).not.toContain('Earlier values')
  expect(index.text).toContain('Later values')
})
it('finds duplicate and translated headings and maps text across inline formatting',()=>{
  const {root}=mount('<h2>May close!</h2><h2>May close!</h2><h2>五月收據</h2><p>需要<strong>兩張</strong>折讓單</p>')
  expect(readingAnchor(root,'may-close-1')).toBe(root.querySelectorAll('h2')[1])
  expect(readingAnchor(root,'五月收據')).toBe(root.querySelectorAll('h2')[2])
  expect(readingAnchor(root,'later')).toBeUndefined()
  const index=indexReading(root)
  const needle='需要兩張折讓單'
  const at=index.text.indexOf(needle)
  expect(index.range(at,at+needle.length).toString()).toBe(needle)
})
it('only loads verified, local relative raster assets from the same source and revision',async()=>{
  const {root,anchors}=mount('<img alt="chart" src="./chart.png"><img alt="same chart" src="chart.png">' +
    '<img src="https://example.org/remote.png"><img src="/else/other.png"><img src="../old.png">' +
    '<img src="page.html"><img src="other.png"><img src="file:///elsewhere.png">')
  const request=vi.fn(async (_,params)=>({
    ...params,revision:params.path==='reports/other.png'?'wrong':'one',source:'proposal',mediaType:'image/png',
    totalBytes:4,width:4,height:1,dataBase64:'dGVzdA==',
  }))
  await loadDocumentImages(root,{file:{path:'reports/readme.html',source:'proposal',revision:'one'},
    bridge:{request},active:()=>true,sessionId:'sample',hrefOf:el=>anchors.get(el)})
  expect(request.mock.calls.map(([,p])=>p.path)).toEqual(['reports/chart.png','old.png','reports/other.png'])
  expect(request.mock.calls.every(([k,p])=>k==='previewFileBytes'&&p.revision==='one'&&p.sessionId==='sample')).toBe(true)
  expect(root.querySelectorAll('img[src]')).toHaveLength(3)
  expect(root.querySelector('img[src]').src).toBe('data:image/png;base64,dGVzdA==')
  expect(root.querySelectorAll('img[src^="http"]')).toHaveLength(0)
})
it('makes a late asset result harmless after leaving the file',async()=>{
  const {root,anchors}=mount('<img src="first.png"><img src="second.jpg">')
  const gate=Promise.withResolvers(),request=vi.fn(()=>gate.promise)
  let active=true
  const work=loadDocumentImages(root,{file:{path:'a.md',source:'workspace'},bridge:{request},
    active:()=>active,sessionId:'sample',hrefOf:el=>anchors.get(el)})
  active=false
  gate.resolve({source:'workspace',path:'first.png',width:1,height:1,mediaType:'image/png',totalBytes:3,dataBase64:'YWJj'})
  await work
  expect(request).toHaveBeenCalledOnce()
  expect(root.querySelector('img[src]')).toBeNull()
})
it('carries a bookmark only until the next explicit opening and waits for image layout',()=>{
  const {root}=mount('<h1>Hello</h1>')
  const tabs=sidebarTabs({setItem(){},getItem(){}},'example')
  tabs.openFile('report.html',undefined,true)
  const memory=tabs.readerState('file:report.html','birth')
  memory.position=1981
  expect(tabs.readerState('file:report.html','birth')).toBe(memory)
  tabs.openFile('report.html',undefined,true)
  expect(tabs.readerState('file:report.html','birth')).toEqual({})
  let max=1870, top=0
  Object.defineProperty(root,'scrollTop',{get:()=>top,set:value=>{top=Math.min(value,max)}})
  const reader=trackReadingPosition(root,false,memory)
  expect(top).toBe(1870)
  root.dispatchEvent(new dom.window.Event('scroll'))
  expect(memory.position).toBe(1981)
  max=2100
  reader.place()
  expect(top).toBe(1981)
  top=37
  root.dispatchEvent(new dom.window.Event('scroll'))
  reader.place()
  expect(top).toBe(37)
  expect(memory.position).toBe(37)
  reader.close()
})
it('remembers only live tab state within one visit and does not save an unsubmitted address',()=>{
  const sessions=conversationDrafts()
  const saved=new Map()
  const storage={getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)}
  const open=(id='session',folder='one',window=sessions)=>sidebarTabs(storage,id,window,folder)
  const current=open()
  const browser='browser:00000000-1234-4567-8000-980000000011'
  current.show(browser)
  current.readerState(browser,'a').address='https://never-requested.invalid/'
  current.openFile('test.md',undefined,true)
  expect(open().readerState(browser,'a').address).toContain('never-requested')
  expect([...saved.values()].join('')).not.toContain('never-requested')
  expect(open('session','elsewhere').readerState(browser,'a')).toEqual({})
  expect(open('session','one',conversationDrafts()).readerState(browser,'a')).toEqual({})
  expect(open().readerState(browser,'different')).toEqual({})
  current.close(browser)
  current.show(browser)
  expect(current.readerState(browser,'a')).toEqual({})
})
it.each(['wheel','touchstart','keydown','pointerdown'])('does not override a %s while waiting for late images',event=>{
  const {root}=mount('<p>Waiting</p>')
  let max=50,top=0
  Object.defineProperty(root,'scrollTop',{get:()=>top,set:value=>{top=Math.min(value,max)}})
  const memory={position:200}
  const reader=trackReadingPosition(root,false,memory)
  root.dispatchEvent(new dom.window.Event(event))
  top=32
  root.dispatchEvent(new dom.window.Event('scroll'))
  max=200
  reader.place()
  expect(top).toBe(32)
  expect(memory.position).toBe(32)
  reader.close()
})
it('joins only consecutive pages of an unchanged report and retains paging on large reports',async()=>{
  const initial={path:'a.htm',version:'x',revision:'r',source:'proposal',content:'<b>',offset:0,nextOffset:3,totalBytes:8}
  const next={...initial,content:'a</b>',offset:3,nextOffset:undefined}
  const request=vi.fn(async()=>next)
  const read=data=>readReport({request},'chat',data,()=>true)
  const result=await read(initial)
  expect(result).toMatchObject({content:'<b>a</b>',offset:0})
  expect(request).toHaveBeenCalledExactlyOnceWith('previewFile',{path:'a.htm',sessionId:'chat',revision:'r',version:'x',offset:3})
  for (const changed of [{version:'new'},{revision:'rr'},{source:'workspace'},{path:'b.html'},{offset:5},{totalBytes:17}]){
    request.mockResolvedValueOnce({...next,...changed})
    await expect(read(initial)).rejects.toThrow()
  }
  request.mockClear()
  const large={...initial,totalBytes:1024*1024+1}
  expect(await read(large)).toBe(large)
  expect(await readReport({request},'chat',initial,()=>false)).toBeUndefined()
  expect(request).not.toHaveBeenCalled()
})
