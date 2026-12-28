import { expect, it, vi } from 'vitest'
import actions from '../src/document-actions.cjs'
import { documentLink, inlineFile, displayPath } from '../src/document-links.mjs'

const windows='D:\\試用 工作區\\neo'
it.each([
  ['D:/試用%20工作區/neo/docs/a.html', undefined, {path:'docs/a.html'}],
  ['file:///D:/試用%20工作區/neo/docs/a.html#摘要', undefined, {path:'docs/a.html',location:{heading:'摘要'}}],
  ['d:\\試用 工作區\\NEO\\records\\v1.md:2', undefined, {path:'records/v1.md',location:{line:2}}],
  ['/D:/試用 工作區/Neo/a.js#L7-L9',undefined,{path:'a.js',location:{line:7,endLine:9}}],
  ['../a%20b/%232.md:3:4','docs/guide.html',{path:'a b/#2.md',location:{line:3,column:4}}],
  ['ledger.pdf#page=2','docs/guide.html',{path:'docs/ledger.pdf',location:{page:2}}],
  ['../parts/./100%25.md','one/two/guide.md',{path:'one/parts/100%.md'}],
  ['#%E6%9C%88%E7%B5%90','notes/guide.html',{fragment:'月結'}],
  ['https://demo.invalid/guide.html?q=a#b','README.md',{url:'https://demo.invalid/guide.html?q=a#b'}],
])('resolves %s against the selected workspace or document', (value, from, expected) => {
  expect(documentLink(value,windows,from)).toEqual(expected)
})

it('treats Unix roots as case sensitive and declines unrelated volumes, schemes and escaped parent paths', () => {
  expect(documentLink('file:///home/dev/repo/a.md','/home/dev/repo')).toEqual({path:'a.md'})
  expect(documentLink('/home/dev/REPO/a.md','/home/dev/repo')).toBeUndefined()
  for (const href of [
    '\\\\network\\folder\\file.html','//host/shared.jpg','file://host/dir/report.html',
    'D:/試用 工作區/neo2/a.md','file:///D:/other/note.pdf','C:/試用 工作區/neo/README',
    'd:/試用 工作區/NEO/../outside.txt','../../a.html','../%2E%2E/a.txt','%2F%2Fdrive/a',
    'https://name:password@site.invalid/','mailto:someone','about:blank','script:abc','a/%00file.md',
    'http://example.org/\nfoo','data:text/plain,abc','x/..','../..','bad%/path',
  ]) expect(documentLink(href,windows,'docs/README.md'),href).toBeUndefined()
})

it('keeps code expressions as examples while supporting exact filename hints', () => {
  expect(inlineFile('docs/季度報告.html',windows)).toEqual({path:'docs/季度報告.html'})
  expect(inlineFile('README.md',windows)).toEqual({path:'README.md'})
  for (const s of ['1.0','a/b','a.x','version:3','doTask()','status:done','https://host/a.md',' print(foo.txt) '])
    expect(inlineFile(s,windows)).toBeUndefined()
  expect(displayPath(windows,'docs/report.html')).toBe(windows+'\\docs\\report.html')
  expect(displayPath('/folder/','sub/doc.md')).toBe('/folder/sub/doc.md')
})

const supplied={sessionId:'current',kind:'file',path:'docs/report.html',version:'seen'}
const item={kind:'file',path:'D:\\work\\docs\\report.html',version:'seen'}
function ports() {
  return {
    resolve:vi.fn(async () => item),check:vi.fn(),text:k=>k,
    relative:path=>path.startsWith('D:\\work\\')?path.slice(8).replaceAll('\\','/'):null,
    shell:{openPath:vi.fn(async () => ''),openExternal:vi.fn(),showItemInFolder:vi.fn()},
    clipboard:{writeText:vi.fn()},
  }
}
it('uses only the verified native item for document actions and checks the active session again',async()=>{
  const p=ports()
  for(const action of ['workspace/show-item','workspace/copy-item','workspace/open-document'])
    await actions.documentAction(action,supplied,p)
  expect(p.shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(item.path)
  expect(p.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(item.path)
  expect(p.shell.openPath).toHaveBeenCalledExactlyOnceWith(item.path)
  expect(p.resolve).toHaveBeenCalledTimes(3)
  expect(p.check).toHaveBeenCalledTimes(6)
  expect(p.shell.openExternal).not.toHaveBeenCalled()
})
it('never substitutes a different native item, version or late result',async()=>{
  const p=ports(),gate=Promise.withResolvers()
  for(const invalid of [{...item,kind:'folder'},{...item,version:'later'},{...item,path:'D:\\other\\report.html'}]){
    p.resolve.mockResolvedValueOnce(invalid)
    await expect(actions.documentAction('workspace/open-document',supplied,p)).rejects.toThrow()
  }
  p.resolve.mockReturnValueOnce(gate.promise)
  const late=actions.documentAction('workspace/open-document',supplied,p)
  p.check.mockImplementation(()=>{throw Error('switched')})
  gate.resolve(item)
  await expect(late).rejects.toThrow('switched')
  expect(p.shell.openPath).not.toHaveBeenCalled()
})
it('limits the OS handoff to explicit document types or web destinations', async()=>{
  const p=ports()
  for (const name of ['run.js','report.pdf.bat','app.lnk','app.exe','x.url','file.hta','shell.ps1','folder','work.zip'])
    await expect(actions.documentAction('workspace/open-document',{...supplied,path:name},p))
      .rejects.toMatchObject({code:'NOT_A_DOCUMENT'})
  expect(p.shell.openPath).not.toHaveBeenCalled()
  expect(p.resolve).not.toHaveBeenCalled()
  for(const url of ['file:///C:/book.html','example.com','https://user@example.org','http://a\\b/','ftp://books.test','//example.com'])
    await expect(actions.documentAction('window/open-url',{url},p)).rejects.toMatchObject({code:'INVALID_BROWSER_URL'})
  expect(p.shell.openExternal).not.toHaveBeenCalled()
  await actions.documentAction('window/open-url',{url:'https://sample.invalid/a'},p)
  expect(p.shell.openExternal).toHaveBeenCalledExactlyOnceWith('https://sample.invalid/a')
  p.shell.openPath.mockResolvedValueOnce('No handler')
  await expect(actions.documentAction('workspace/open-document',supplied,p)).rejects.toMatchObject({code:'FILE_OPEN_FAILED'})
})
it('presents native editing availability without exposing password selections or reading the clipboard',()=>{
  const menu=data=>actions.nativeEditMenu(data,v=>v).filter(v=>v.role)
  expect(menu({})).toEqual([])
  const ordinary={isEditable:true,editFlags:{canCopy:true,canCut:true,canSelectAll:true},selectionText:'name'}
  expect(menu(ordinary).filter(row=>row.enabled).map(row=>row.role)).toEqual(['cut','copy','selectAll'])
  expect(menu({...ordinary,isEditable:false}).map(v=>v.role)).toEqual(['copy'])
  expect(menu({...ordinary,inputFieldType:'password'}).map(v=>v.role)).not.toContain('copy')
  expect(menu({...ordinary,inputFieldType:'password'}).map(v=>v.role)).not.toContain('cut')
})
