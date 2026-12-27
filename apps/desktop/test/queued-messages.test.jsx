import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QueuedMessages, returnedMessages } from '../src/QueuedMessages.jsx'
import { resolveDelivery } from '../src/composer-delivery.mjs'

let root, props, done, fail
const item = { text: '這段文字', inputId: 'one', status: 'queued', admitted: 41 }
const receipt = { inputId: 'one', admitted: 41, status: 'cancelled', text: item.text }
const render = (changes = {}) => act(async () => {
  props = { ...props, ...changes }
  root.render(<QueuedMessages key={props.owner} {...props} />)
})
const button = (text) => document.querySelector('button[aria-label="' + text + '"]')
const press = (text) => act(async () => button(text).click())

beforeEach(() => {
  const { window } = new JSDOM('<main></main>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.querySelector('main'))
  props = {
    bridge: { request: vi.fn(() => new Promise((resolve, reject) => { done = resolve; fail = reject })) },
    sessionId: 'a', birth: 'birth', owner: 'folder/a/birth', held: returnedMessages(),
    modelText: () => 'model', queued: [item], report: vi.fn(), refresh: vi.fn(), take: vi.fn(() => true),
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

it('withdraws one plain queued message by exact admission and waits for its receipt', async () => {
  await render()
  await press('取回編輯')
  await press('取消排隊')
  expect(props.bridge.request).toHaveBeenCalledTimes(1)
  expect(props.bridge.request).toHaveBeenCalledWith('cancelQueued', {
    sessionId: 'a', birth: 'birth', inputId: 'one', admitted: 41, textOnly: true,
  })
  expect(props.take).not.toHaveBeenCalled()
  await render({ queued: [] })
  await act(async () => done(receipt))
  expect(props.take).toHaveBeenCalledWith(item.text)
  expect(props.held.read(props.owner)).toBeUndefined()
})

it('does not send a general stop or restore text if the queued turn has already started', async () => {
  await render()
  await press('取回編輯')
  await act(async () => fail(Object.assign(Error('now running'), { code: 'QUEUE_CHANGED' })))
  expect(props.take).not.toHaveBeenCalled()
  expect(props.report).toHaveBeenCalledWith('now running')
  expect(props.refresh).toHaveBeenCalledOnce()
  expect(props.bridge.request).toHaveBeenCalledTimes(1)
  expect(button('取消排隊').disabled).toBe(false)
})

it('ordinary cancel does not request text or try to edit a call', async () => {
  await render()
  await press('取消排隊')
  expect(props.bridge.request).toHaveBeenCalledWith('cancelQueued', {
    sessionId: 'a', birth: 'birth', inputId: 'one', admitted: 41,
  })
  await act(async () => done(receipt))
  expect(props.take).not.toHaveBeenCalled()
})

it('never writes over late typing or restores text in another session generation', async () => {
  const owner = props.owner, take = props.take
  await render()
  await press('取回編輯')
  await render({ owner: 'folder/a/new-birth', birth: 'new-birth', queued: [] })
  await act(async () => done(receipt))
  expect(take).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain(item.text)
  await render({ owner, birth: 'birth', take: undefined })
  expect(document.body.textContent).toContain(item.text)
  expect(document.querySelector('.neo-action').disabled).toBe(true)
  await render({ take })
  await act(async () => document.querySelector('.neo-action').click())
  expect(take).toHaveBeenCalledWith(item.text)
  expect(document.body.textContent).toBe('')
})

it('keeps a retrieved draft if a new draft appeared between the click and receipt', async () => {
  await render()
  await press('取回編輯')
  await render({ take: undefined, queued: [] })
  await act(async () => done(receipt))
  expect(document.querySelector('.neo-action').disabled).toBe(true)
  await press('捨棄已取回的訊息')
  expect(props.held.read(props.owner)).toBeUndefined()
})

it('excludes non-human or rich messages from take back and collapses a long queue', async () => {
  const queued = [
    { origin: { kind: 'goal' } }, { images: [{}] }, { referenceNames: ['example'] }, { references: [{}] },
    { origin: { kind: 'host', purpose: 'teammate' } }, { inputId: 'video:abc' },
  ].map((value, index) => ({ ...item, inputId: 'row-' + index, ...value }))
  await render({ queued })
  expect(document.querySelectorAll('.neo-queued')).toHaveLength(1)
  await act(async () => document.querySelector('.neo-queue-fold').click())
  expect(document.querySelectorAll('.neo-queued')).toHaveLength(6)
  expect(button('取回編輯')).toBeNull()
  expect(button('取消等待整理')).toBeTruthy()
  expect(props.bridge.request).not.toHaveBeenCalled()
})

it('falls back to queue for media without changing explicitly requested delivery', () => {
  expect(resolveDelivery({ text: 'compare' }, true, 'steer', true)).toMatchObject({ kind: 'queue', alternate: undefined })
  expect(resolveDelivery({ text: 'compare', delivery: 'steer' }, true, 'queue', true).kind).toBe('steer')
  expect(resolveDelivery({ text: 'compare' }, true, 'steer').alternate).toBe('queue')
  expect(resolveDelivery({ text: 'compare' }, true, 'queue').alternate).toBe('steer')
  for (const draft of [{ text: '/goal x' }, { text: '/queue x' }, { text: '/btw x' },
    { text: 'x', references: [{}] }, { text: '' }, { text: 'x', delivery: 'steer' }])
    expect(resolveDelivery(draft, true, 'queue').alternate).toBeUndefined()
  expect(resolveDelivery({ text: 'next' }, false, 'queue').alternate).toBeUndefined()
})
