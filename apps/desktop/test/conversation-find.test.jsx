import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { label, message } from '@ih-neo/ui-language'
import { ConversationSearch } from '../src/ConversationSearch.jsx'
import { HistoricalConversation } from '../src/HistoricalConversation.jsx'
import { conversationRange, highlightConversation } from '../src/conversation-highlight.mjs'

vi.mock('../build/retained.mjs', () => ({
  SearchInput: ({ clearLabel, onClear, ...props }) => (
    <><input type="search" {...props} />{props.value && <button aria-label={clearLabel} onClick={onClear} />}</>
  ),
}))
vi.mock('../src/RecordedTool.jsx', () => ({ toolLabel: name => name }))
vi.mock('../src/AttachmentTimeline.jsx', () => ({
  AttachmentTimeline: ({ rows, targetSeq }) => (
    <div className="timeline">
      {rows.map(row => <div key={row.id} data-search-target={row.seqs?.includes(targetSeq) || undefined}>
        <div className="timeline-message">{row.text}</div>
      </div>)}
    </div>
  ),
}))

const here = { sessionScope: 'a', directoryId: 'disk-a', workspace: '/alpha' }
const sessionId = 'main'
const birth = 'a'.repeat(64)
const query = 'needle'
const answer = '🙂 needle and another needle'
const selection = { scope: 'session', sessionScope: 'a', sessionId, birth }
const passage = (revision = 6, text = answer) => ({
  revision, anchor: revision + '.sample', previous: 'before', next: 'after',
  events: [{ revision, fact: { type: 'turn/end', answer: text, inputId: 'q', start: 2 } }],
})
const hit = (offset, extra = {}) => ({
  sessionId, birth, folderId: 'a', workspace: here.workspace, directoryId: here.directoryId,
  revision: 6, anchor: '6.sample', title: 'Example', role: 'assistant',
  before: 'Private excerpt ', match: query, after: ' …', offset, length: query.length, ...extra,
})
const first = hit(answer.indexOf(query)), second = hit(answer.lastIndexOf(query))
const page = (hits, next = null) => ({ hits, next, issues: [] })
const find = selector => document.querySelector(selector)
const hits = () => [...document.querySelectorAll('[data-hit]')]
const click = node => act(async () => node.click())
const tick = (ms = 200) => act(async () => vi.advanceTimersByTimeAsync(ms))
const key = (node, key, options) => act(async () => {
  node.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options }))
})
function type(text) {
  return act(async () => {
    const input = find('input')
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
let dom, root, memory, bridge, open, back, respond, listeners, highlights
const render = child => act(async () => root.render(child))
const search = (info = here, version = birth) => render(<ConversationSearch
  bridge={bridge} info={info} sessionId={sessionId} birth={version} memory={memory} close={open}
  navigation={{ state: { folders: [] } }} />)
const history = (info = here, initial = passage()) => render(<HistoricalConversation
  bridge={bridge} {...info} sessionId={sessionId} initial={initial} memory={memory} onResults={back} />)

beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid/' })
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  window.requestAnimationFrame = fn => setTimeout(fn, 1)
  window.cancelAnimationFrame = clearTimeout
  highlights = new Map()
  window.CSS = { highlights }
  window.Highlight = class { constructor(range) { this.range = range } }
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  memory = { current: { ...selection } }
  open = vi.fn()
  back = vi.fn()
  listeners = new Set()
  respond = async kind => {
    if (kind === 'search/start') return page([first, second])
    if (kind === 'search/open') return { opened: true }
    if (kind === 'history/window') return passage(3, 'Earlier')
  }
  bridge = {
    request: vi.fn((kind, args) => respond(kind, args)),
    onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
    expect(listeners.size).toBe(0)
    expect(highlights.size).toBe(0)
    expect(window.localStorage.length).toBe(0)
  } finally {
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

it('starts in this chat, respects composition and restores the active occurrence after navigating context', async () => {
  await search()
  expect(find('select').value).toBe('session')
  expect(document.activeElement).toBe(find('input'))
  await act(async () => find('input').dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })))
  await type(query)
  await tick()
  expect(bridge.request).not.toHaveBeenCalled()
  await act(async () => find('input').dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true })))
  await tick()
  expect(bridge.request).toHaveBeenCalledWith('search/start', expect.objectContaining({
    scope: 'session', sessionId, birth, query,
  }))
  await key(find('input'), 'Enter', { isComposing: true })
  expect(open).not.toHaveBeenCalled()
  await key(find('input'), 'ArrowUp')
  expect(document.activeElement).toBe(hits()[1])
  await click(hits()[1])
  expect(open).toHaveBeenCalledOnce()
  expect(JSON.stringify(memory)).not.toContain('Private excerpt')
  await history()
  await tick()
  const range = () => highlights.get('neo-conversation-match')?.range
  expect(range().startOffset).toBe(second.offset)
  await key(find('section'), 'F3', { shiftKey: true })
  await tick()
  expect(range().startOffset).toBe(first.offset)
  await click(find('[aria-label="較早片段"]'))
  expect(bridge.request).toHaveBeenCalledWith('history/window', {
    sessionId, direction: 'before', anchor: 'before', origin: '6.sample',
  })
  expect(highlights.size).toBe(0)
  await click([...document.querySelectorAll('button')].find(b => b.textContent === '回到命中處'))
  await tick()
  expect(range().toString()).toBe(query)
  await click(find('[aria-label="下一個搜尋結果"]'))
  await key(find('section'), 'Escape')
  expect(back).toHaveBeenCalledOnce()
  await search()
  await tick()
  expect(find('input').value).toBe(query)
  expect(document.activeElement).toBe(hits()[1])
  expect(hits()[1].getAttribute('aria-current')).toBe('true')
  expect(bridge.request.mock.calls.filter(([kind]) => kind === 'search/start')).toHaveLength(2)
})

it('revalidates later pages, navigates distinct records, and drops stale responses on a session replacement', async () => {
  const later = hit(first.offset, { revision: 3, anchor: '3.sample' })
  const pending = Promise.withResolvers()
  respond = async (kind, args) => {
    if (kind === 'search/start') return args.query === 'old' ? pending.promise : page([first], 'cursor')
    if (kind === 'search/more') return page([later])
    if (kind === 'history/window') return passage(Number(args.anchor.split('.')[0]))
  }
  memory.current.query = query
  await search()
  await tick()
  await click(find('.neo-search-footer button'))
  await click(hits()[1])
  await history(here, passage(3))
  await click(find('[aria-label="上一個搜尋結果"]'))
  expect(bridge.request).toHaveBeenCalledWith('history/window', {
    sessionId, direction: 'around', anchor: '6.sample', origin: '3.sample',
  })
  await click(find('[aria-label="下一個搜尋結果"]'))
  await click(find('header button'))
  expect(back).toHaveBeenCalledOnce()
  await search()
  await tick()
  expect(hits()).toHaveLength(2)
  expect(document.activeElement).toBe(hits()[1])
  await type('old')
  await tick()
  await search(here, 'b'.repeat(64))
  await act(async () => pending.resolve(page([second])))
  expect(find('input').value).toBe('')
  expect(hits()).toHaveLength(0)
})

it('restores a cross-workspace result only for the verified destination and leaves the global scope available', async () => {
  const other = { sessionScope: 'b', directoryId: 'disk-b', workspace: '/beta' }
  const elsewhere = hit(first.offset, { folderId: 'b', directoryId: 'disk-b', workspace: '/beta' })
  memory.current = { sessionScope: 'a', scope: 'all', query }
  respond = async kind => kind === 'search/start' ? page([elsewhere]) : undefined
  await search()
  await tick()
  expect(find('select').value).toBe('all')
  await key(find('input'), 'Enter')
  await history(other)
  await click(find('header button'))
  expect(back).toHaveBeenCalledOnce()
  await search(other)
  await tick()
  expect(find('input').value).toBe(query)
  expect(find('select').value).toBe('all')
  expect(document.activeElement).toBe(hits()[0])
  await search(other, 'b'.repeat(64))
  expect(find('input').value).toBe('')
  await render(<ConversationSearch bridge={bridge} info={other} sessionId="unrelated" birth={birth}
    memory={memory} navigation={{ state: { folders: [] } }} close={open} />)
  expect(find('input').value).toBe('')
  await history(here)
  expect(find('.neo-conversation-find')).toBeNull()
  await search(here)
  expect(find('input').value).toBe('')
})

it('keeps a reading shortcut separate from a previous search for the same passage', async () => {
  await search()
  await type(query)
  await tick()
  await click(hits()[0])
  await render(<HistoricalConversation reading bridge={bridge} {...here} sessionId={sessionId}
    initial={passage()} memory={memory} latest={back} onResults={open} />)
  expect(find('.neo-conversation-find')).toBeNull()
  expect(find('.neo-history-source')).toBeNull()
  expect(find('header strong').textContent).toBe('上次閱讀位置')
  await click(find('header button'))
  await click([...document.querySelectorAll('button')].find(b => b.textContent === '回到上次閱讀位置'))
  expect(find('[data-search-target]').textContent).toBe(answer)
  await click(find('header button:last-child'))
  expect(back).toHaveBeenCalledOnce()
})

it('can land on a stop notice that is outside ordinary text search', async () => {
  const initial = { ...passage(), events: [{ revision: 6, fact: { type: 'turn/stopped', inputId: 'q', start: 2 } }] }
  await render(<HistoricalConversation reading bridge={bridge} {...here} sessionId={sessionId} initial={initial} />)
  expect(find('[data-search-target]')).not.toBeNull()
})

it('keeps an editable query and restores the selected hit after loading more than one page', async () => {
  const a = { ...first, heading: '期末備註 0001' }
  const b = { ...second, heading: '期末備註 0001' }
  const later = hit(0, { revision: 3, anchor: '3.sample', heading: '期末備註 0002' })
  respond = async kind => kind === 'search/start' ? page([a, b], 'next') :
    kind === 'search/more' ? page([later]) : undefined
  await search()
  await type(query)
  await tick()
  expect(find('.neo-hit-heading').textContent).toBe(a.heading)
  await click(find('.neo-search-footer button'))
  await key(find('input'), 'ArrowDown')
  await key(hits()[0], 'End')
  expect(document.activeElement).toBe(hits()[2])
  await key(hits()[2], 'Home')
  expect(document.activeElement).toBe(hits()[0])
  await key(hits()[0], 'f', { ctrlKey: true })
  expect(document.activeElement).toBe(find('input'))
  expect(find('input').selectionEnd).toBe(query.length)
  await click(hits()[0])
  expect(JSON.stringify(memory)).not.toContain('期末備註')
  await history()
  await key(find('section'), 'Escape')
  await search()
  await tick()
  expect(hits()).toHaveLength(3)
  expect(document.activeElement).toBe(hits()[0])
})

it('uses a single revalidation for 100 → 101 and 200 → 201, keeping the journal origin', async () => {
  const hits = Array.from({ length: 201 }, (_, i) => hit(first.offset, {
    revision: 603 - 3 * i, anchor: (603 - 3 * i) + '.item',
  }))
  const firstPage = () => page(hits.slice(0, 100), 'more1')
  const pass = item => ({ ...passage(item.revision), anchor: item.anchor })
  const read = (kind, args) => {
    if (kind === 'search/start') return firstPage()
    if (kind === 'search/more') return args.cursor === 'more1'
      ? page(hits.slice(100, 200), 'more2') : page([hits[200]])
    if (kind === 'history/window') return pass(hits.find(x => x.anchor === args.anchor))
  }
  respond = async (kind, args) => read(kind, args)
  await search()
  await type(query)
  await tick()
  await click(find('[data-hit]:last-child'))
  const oldAnchor = hits[99].anchor
  await history(here, pass(hits[99]))
  bridge.request.mockClear()
  const next = () => find('[aria-label="下一個搜尋結果"]')
  const counter = () => find('.neo-conversation-find [role=status]').textContent
  expect(counter()).toBe('100 / 100+')
  expect(next().disabled).toBe(false)
  await key(find('section'), 'F3')
  expect(counter()).toBe('101 / 200+')
  await key(find('section'), 'F3', { shiftKey: true })
  expect(counter()).toBe('100 / 200+')
  for (let i = 100; i < hits.length; i++) await click(next())
  expect(next().disabled).toBe(true)
  expect(counter()).toBe('201 / 201')
  expect(memory.current).toMatchObject({ origin: oldAnchor, index: 200, loaded: 201, more: false })
  expect(JSON.stringify(memory)).not.toContain('Private excerpt')
  const calls = kind => bridge.request.mock.calls.filter(([name]) => name === kind).map(([,args]) => args)
  expect(calls('search/start')).toEqual([expect.objectContaining({ scope: 'session', sessionId, birth, query, limit: 100 })])
  expect(calls('search/more').map(x => x.cursor)).toEqual(['more1', 'more2'])
  expect(calls('search/close')).toEqual([{ dialog: calls('search/start')[0].dialog }])
  expect(calls('history/window').every(x => x.origin === oldAnchor)).toBe(true)
  expect(calls('history/window').at(-1).anchor).toBe('3.item')
})

it('finds the original selection even after more than a page of newer matches arrived', async () => {
  const pageOf = (n, base) => Array.from({ length: n }, (_, i) => hit(i * 10, { revision: base, anchor: base + '.sample' }))
  const original = pageOf(100, 6)
  const added = pageOf(101, 9)
  let count = 0
  respond = async (kind, args) => {
    if (kind === 'search/start') return ++count === 1 ? page(original) : page(added.slice(0, 100), 'second')
    if (kind === 'search/more') return args.cursor === 'second'
      ? page([added[100], ...original.slice(0, 99)], 'third') : page([original[99]])
  }
  await search()
  await type(query)
  await tick()
  await click(hits().at(-1))
  await history()
  await key(find('section'), 'Escape')
  await search()
  await tick()
  expect(hits()).toHaveLength(201)
  expect(document.activeElement).toBe(hits()[200])
  expect(find('[role=alert]')).toBeNull()
})

it('advances past the exact offset even if new hits shifted the page, without rereading a shared message', async () => {
  const newer = hit(0, { revision: 9, anchor: '9.sample' })
  let count = 0
  respond = async kind => {
    if (kind === 'search/start') return page(count++ ? [newer] : [first], 'next')
    if (kind === 'search/more') return page([first, second])
  }
  await search()
  await type(query)
  await tick()
  await click(hits()[0])
  await history()
  await key(find('section'), 'F3')
  expect(find('.neo-conversation-find [role=status]').textContent).toBe('2 / 2')
  expect(memory.current.positions.map(x => x.offset)).toEqual([first.offset, second.offset])
  expect(bridge.request.mock.calls.some(([method]) => method === 'history/window')).toBe(false)
})

it.each(['other workspace', 'other birth', 'other chat', 'old offset', 'stale window'])(
  'does not move the current hit or keep a cursor after %s', async cause => {
    const later = hit(1, { anchor: '3.sample', revision: 3 })
    let reads = 0
    respond = async kind => {
      if (kind === 'history/window') return passage(9)
      if (kind !== 'search/start') return
      if (!reads++) return page([first], 'older')
      if (cause === 'other workspace') later.directoryId = 'replacement'
      if (cause === 'other birth') later.birth = 'b'.repeat(64)
      if (cause === 'other chat') later.sessionId = 'another'
      return page([cause === 'old offset' ? second : first, later])
    }
    await search()
    await type(query)
    await tick()
    await click(hits()[0])
    await history()
    bridge.request.mockClear()
    await key(find('section'), 'F3')
    expect(memory.current.index).toBe(0)
    expect(memory.current.positions).toHaveLength(1)
    expect(find('[role=alert]').textContent).toContain('重新搜尋')
    expect(bridge.request.mock.calls.filter(([name])=>name==='search/close')).toHaveLength(1)
    expect(bridge.request.mock.calls.filter(([name])=>name==='history/window')).toHaveLength(cause === 'stale window' ? 1 : 0)
  },
)

it('cancels a deferred page as soon as the historical view becomes hidden and ignores its late reply', async () => {
  const pause = Promise.withResolvers()
  let starts = 0
  respond = async method => {
    if (method === 'search/start') return ++starts === 1 ? page([first], 'more') :
      starts === 2 ? pause.promise : page([first, second])
    if (method === 'search/more') throw Error('Unexpected request after dismissal')
  }
  await search()
  await type(query)
  await tick()
  await click(hits()[0])
  await history()
  bridge.request.mockClear()
  const renderHistory = suspended => render(<HistoricalConversation bridge={bridge} {...here} sessionId={sessionId}
    initial={passage()} memory={memory} onResults={back} suspended={suspended} />)
  await key(find('section'), 'F3')
  expect(find('[aria-label="下一個搜尋結果"]').disabled).toBe(true)
  await key(find('section'), 'Escape')
  expect(back).toHaveBeenCalledOnce()
  await renderHistory(true)
  expect(bridge.request.mock.calls.map(([name])=>name)).toEqual(['search/start', 'search/close'])
  await renderHistory(false)
  await act(async () => pause.resolve(page([first], 'old')))
  expect(memory.current.index).toBe(0)
  expect(find('[role=alert]')).toBeNull()
  await key(find('section'), 'F3')
  expect(memory.current.index).toBe(1)
  expect(bridge.request.mock.calls.some(([name])=>name==='search/more')).toBe(false)
})

it('tracks rendered text across Markdown nodes without changing markup or guessing a hidden occurrence', () => {
  const row = document.createElement('div')
  row.innerHTML = '<p>🙂 One <strong>Need</strong><code>le</code> and needle</p><button>needle</button>'
  const markup = row.innerHTML
  const source = '🙂 **One** Needle and needle'
  const range = conversationRange(row, source, query, hit(source.indexOf('Needle')))
  expect(range.toString()).toBe('Needle')
  expect(range.startContainer.parentElement.nodeName).toBe('STRONG')
  expect(range.endContainer.parentElement.nodeName).toBe('CODE')
  expect(conversationRange(row, source + ' [link](needle)', query, hit(source.lastIndexOf(query)))).toBeUndefined()
  expect(row.innerHTML).toBe(markup)
})

it.each([true, false])('centers a late-mounted hit once and respects reader movement (CSS highlights %s)', async supported => {
  const area = document.createElement('section'), port = document.createElement('div')
  if (!supported) window.Highlight = undefined
  port.className = 'timeline'
  area.append(port)
  port.getBoundingClientRect = () => ({ top: 100, height: 300 })
  window.Range.prototype.getBoundingClientRect = () => ({ top: 900, height: 20 })
  port.scrollTop = 30
  const release = highlightConversation(area, answer, query, second)
  await tick()
  expect(highlights.size).toBe(0)
  const row = document.createElement('p')
  row.dataset.searchTarget = 'true'
  row.textContent = answer
  port.append(row)
  await tick()
  if (supported) expect(highlights.get('neo-conversation-match').range.startOffset).toBe(second.offset)
  expect(port.scrollTop).toBe(690)
  port.scrollTop = 17
  row.remove()
  await tick()
  expect(highlights.size).toBe(0)
  port.append(row)
  await tick()
  expect(highlights.size).toBe(supported ? 1 : 0)
  expect(port.scrollTop).toBe(17)
  release()
  expect(highlights.size).toBe(0)
})

it('refreshes committed messages only in the current session and skips an obsolete query response', async () => {
  const delayed = Promise.withResolvers()
  respond = async (kind, params) => {
    if (kind === 'search/start') return params.query === 'old' ? delayed.promise : page([first])
  }
  await search()
  await type('old')
  await tick()
  await type(query)
  await tick()
  await act(async () => delayed.resolve(page([first, second])))
  expect(hits()).toHaveLength(1)
  const count = () => bridge.request.mock.calls.filter(([kind]) => kind === 'search/start').length
  const commit = id => act(async () => {
    for (const notify of listeners) notify({ sessionId: id, type: 'committed', record: { fact: { type: 'turn/end' } } })
  })
  await commit('other')
  await tick()
  expect(count()).toBe(2)
  await commit(sessionId)
  await tick()
  expect(count()).toBe(3)
})

it('does not widen the scope of an empty chat or navigate to a stale result', async () => {
  memory.current = { ...selection, birth: null, query }
  await search(here, null)
  await tick()
  expect(find('select').value).toBe('session')
  expect(bridge.request).not.toHaveBeenCalled()
  expect(find('[role="status"]').textContent).toContain('尚無')
  memory.current = { ...selection, query }
  respond = async kind => kind === 'search/start' ? page([first]) : { opened: false }
  await search()
  await tick()
  await click(hits()[0])
  expect(open).not.toHaveBeenCalled()
  expect(memory.current.positions).toBeUndefined()
  expect(find('[role="alert"]').textContent).toContain('重新搜尋')
  await click(find('[aria-label="清除關鍵字"]'))
  expect(find('input').value).toBe('')
  expect(memory.current).toBeNull()
})

it.each([
  ['zh-Hant', '搜尋目前會話', '返回搜尋結果', '紀錄 8'],
  ['zh-Hans', '搜索当前会话', '返回搜索结果', '记录 8'],
  ['en', 'Find in this chat', 'Back to results', 'Record 8'],
])('localizes the conversation search controls in %s', (locale, prompt, back, record) => {
  expect(label(locale, '搜尋目前會話')).toBe(prompt)
  expect(label(locale, '返回搜尋結果')).toBe(back)
  expect(message(locale, '紀錄 {revision}', { revision: 8 })).toBe(record)
})
