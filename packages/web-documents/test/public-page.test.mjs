import { it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { fetchPublicPage } from '@ih-neo/web-documents'

const { get, lookup } = vi.hoisted(() => ({ get: vi.fn(), lookup: vi.fn() }))
vi.mock('node:https', () => ({ get }))
vi.mock('node:dns', () => ({ lookup }))

const page='https://example.org/start'
beforeEach(() => { get.mockReset(); lookup.mockReset() })
function response(status, text, headers={}) {
  get.mockImplementationOnce((_url, _options, receive) => {
    const r=Object.assign(Readable.from([Buffer.from(text)]), {
      statusCode:status,headers:{'content-type':'text/html',...headers},
    })
    queueMicrotask(()=>receive(r))
    return new EventEmitter()
  })
}

it('extracts public text, preserves trust labels and follows only the same origin',async()=>{
  response(302,'',{location:'/article'})
  response(200,'<title>April</title><p>Data</p><script>not rendered</script>')
  const value=await fetchPublicPage(page)
  expect(value).toMatchObject({trust:'untrusted-web-content',url:'https://example.org/article',truncated:false})
  expect(value.content).toContain('Data')
  expect(value.content).not.toContain('not rendered')
  const options=get.mock.calls[1][1]
  expect(options.agent).toBe(false)
  expect(options.headers).not.toHaveProperty('cookie')
  expect(options.headers).not.toHaveProperty('authorization')
  const resolve=vi.fn()
  lookup.mockImplementationOnce((_host,_opts,cb)=>cb(null,[{address:'127.0.0.1',family:4}]))
  options.lookup('example.org',{all:true},resolve)
  expect(resolve.mock.calls[0][0].code).toBe('WEB_ADDRESS_UNAVAILABLE')
  lookup.mockImplementationOnce((_host,_opts,cb)=>cb(null,[{address:'2606:4700:4700::1111',family:6}]))
  options.lookup('example.org',{all:true},resolve)
  expect(resolve).toHaveBeenLastCalledWith(null,[{address:'2606:4700:4700::1111',family:6}])
})
it.each(['http://example.org','https://user@example.org','https://localhost/','https://127.0.0.1','https://[::1]/','https://example.org:1234'])('refuses %s before opening a connection',async url=>{
  await expect(fetchPublicPage(url)).rejects.toMatchObject({code:'WEB_INVALID_URL'})
  expect(get).not.toHaveBeenCalled()
})
it('refuses other-origin redirects, large responses and cancelled reads',async()=>{
  response(302,'',{location:'https://elsewhere.example.org'})
  await expect(fetchPublicPage(page)).rejects.toMatchObject({code:'WEB_REDIRECT_BLOCKED'})
  response(200,'',{ 'content-length':'2100000' })
  await expect(fetchPublicPage(page)).rejects.toMatchObject({code:'WEB_RESPONSE_TOO_LARGE'})
  await expect(fetchPublicPage(page,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'})
  expect(get).toHaveBeenCalledTimes(2)
})
