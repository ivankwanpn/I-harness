import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PNG } from '../../../test/fixtures/images.mjs'

vi.mock('../build/retained.mjs', () => ({}))

const a = { workspace: 'one', directoryId: 'a', id: 'same' }
const b = { workspace: 'two', directoryId: 'b', id: 'same' }
const other = { ...a, id: 'other' }
const keyFor = (target) =>
  target && JSON.stringify(['neo-images', target.workspace, target.directoryId, target.id])
const bytes = Buffer.from(PNG, 'base64')
const file = (name) => new window.File([bytes], name, { type: 'image/png' })
const receipt = (name) => ({ name, mediaType: 'image/png', bytes: bytes.length })
const port = () => ({
  request: vi.fn(async (_, { imageData }) => imageData.map(({ name }) => receipt(name))),
})

let dom, root, editor, save, createImageActivity, useImageActivity
beforeEach(async () => {
  dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('FileReader', dom.window.FileReader)
  vi.stubGlobal('BroadcastChannel', undefined)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  ;({ createImageActivity, useImageActivity } = await import('../src/ImageAttachments.jsx'))
  root = createRoot(document.querySelector('main'))
  save = vi.fn()
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

function Workbench({ images, target, bridge }) {
  const key = keyFor(target)
  const activity = useImageActivity(key, images, bridge)
  editor = {
    ...activity,
    add: (input) => activity.run(async () => save(key, await activity.inspect(target.id, [input]))),
  }
  return null
}

function Desktop({ visit, ...props }) {
  const [images] = useState(createImageActivity)
  return <Workbench key={visit} images={images} {...props} />
}
const show = (visit, target, bridge) =>
  act(async () => root.render(<Desktop visit={visit} target={target} bridge={bridge} />))

async function holdRead() {
  const read = FileReader.prototype.readAsDataURL
  let reader, result
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function () {
    reader = this
  })
  const input = file('first.png')
  await act(async () => {
    result = editor.add(input)
  })
  expect(editor.pending).toBe(true)
  return {
    input,
    finish: (abort = false) =>
      act(async () => {
        if (abort) reader.onabort()
        else read.call(reader, input)
        return result
      }),
  }
}

it('keeps the pending lock across visits and validates with the new port for the same draft', async () => {
  const first = port(),
    second = port(),
    back = port()
  await show(1, a, first)
  const read = await holdRead()
  await show(2, b, second)
  expect(editor.busy()).toBe(false)
  const next = file('second.png')
  await act(async () => editor.add(next))
  expect(save.mock.calls[0][0]).toBe(keyFor(b))
  expect(save.mock.calls[0][1][0].blob).toBe(next)
  await show(3, a, back)
  expect(editor.pending).toBe(true)
  editor.dismiss()
  expect(editor.busy()).toBe(true)
  await act(async () => editor.add(file('duplicate.png')))
  expect(back.request).not.toHaveBeenCalled()
  await read.finish()
  expect(first.request).not.toHaveBeenCalled()
  expect(second.request).toHaveBeenCalledTimes(1)
  expect(back.request).toHaveBeenCalledTimes(1)
  expect(back.request).toHaveBeenCalledWith('inspectImages', {
    sessionId: a.id,
    imageData: [{ name: 'first.png', mediaType: 'image/png', dataBase64: PNG }],
  })
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1][0]).toBe(keyFor(a))
  expect(save.mock.calls[1][1][0].blob).toBe(read.input)
  expect(editor.pending).toBe(false)
  expect(editor.error).toBeUndefined()
})

it.each([
  ['a same-named conversation in a different workspace', b, 2],
  ['a different conversation in the same workspace', other, 1],
  ['the workbench without a workspace', null, 2],
])('never sends a late read to %s and restores the retry notice on return', async (_, target, visit) => {
  const first = port(),
    second = port()
  await show(1, a, first)
  const read = await holdRead()
  await show(visit, target, second)
  await read.finish()
  expect(first.request).not.toHaveBeenCalled()
  expect(second.request).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(editor.pending).toBe(false)
  expect(editor.error).toBeUndefined()
  await show(3, a, port())
  expect(editor.pending).toBe(false)
  expect(editor.error).toMatch(/切換會話.*重新選取圖片/)
  await act(async () => editor.dismiss())
  await show(4, a, port())
  expect(editor.error).toBeUndefined()
})

async function holdInspection() {
  const first = port(),
    sent = Promise.withResolvers(),
    reply = Promise.withResolvers()
  first.request.mockImplementationOnce(() => {
    sent.resolve()
    return reply.promise
  })
  await show(1, a, first)
  let result
  await act(async () => {
    result = editor.add(file('first.png'))
    await sent.promise
  })
  return { reply, result }
}

it('saves an accepted inspection to the original draft even if it finishes after leaving', async () => {
  const { reply, result } = await holdInspection()
  const second = port()
  await show(2, b, second)
  await act(async () => {
    reply.resolve([receipt('first.png')])
    expect(await result).toBe(true)
  })
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith(keyFor(a), [expect.objectContaining({ ref: receipt('first.png') })])
  expect(second.request).not.toHaveBeenCalled()
  await show(3, a, port())
  expect(editor.pending).toBe(false)
  expect(editor.error).toBeUndefined()
})

it('surfaces a late VIEW_REPLACED rejection on return without replaying the request', async () => {
  const { reply, result } = await holdInspection()
  const back = port()
  await show(2, b, port())
  await show(3, a, back)
  expect(editor.pending).toBe(true)
  await act(async () => {
    reply.reject(Error('VIEW_REPLACED · 已切換會話。'))
    expect(await result).toBe(false)
  })
  expect(editor.pending).toBe(false)
  expect(editor.error).toMatch(/切換會話.*重新選取圖片/)
  expect(back.request).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  await act(async () => editor.add(file('retry.png')))
  expect(editor.error).toBeUndefined()
  expect(save).toHaveBeenCalledTimes(1)
})

it('unblocks the source after a reader abort and keeps the read error local', async () => {
  const first = port()
  await show(1, a, first)
  const read = await holdRead()
  await show(2, b, port())
  await read.finish(true)
  expect(editor.error).toBeUndefined()
  await show(3, a, port())
  expect(editor.pending).toBe(false)
  expect(editor.error).toBe('無法讀取圖片原檔。')
  expect(first.request).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})
