// Run with audit/check-workbench-ui.mjs --only=images. Use renderer events
// instead of replacing the user's clipboard or opening a system file chooser.
const { app, nativeImage } = require('electron')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const root = process.env.IH_NEO_QA_SOURCE
const folder = process.env.IH_NEO_QA_FOLDER
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const sessionId = 'images-ui'
const reply = '兩張原圖都已收到。'
const sha = (base64) => createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex')

// Reuse the same mounted composer. Changing the text between the successful
// send and the photo would hide a stale draft identity (RC.13).
async function consecutive({ ui, wait, attach, packets, gates, photos }) {
  const preference = value => ui(v => {
    localStorage.setItem('neo-busy-follow-up', v)
    window.dispatchEvent(new Event('neo-follow-up-changed'))
  }, value)
  const enter = async (ctrlKey = false) => {
    const handled = await ui(ctrlKey => {
      const field = document.querySelector('.session-composer .composer-input:enabled')
      field.focus()
      const e = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey, bubbles: true, cancelable: true })
      field.dispatchEvent(e)
      return e.defaultPrevented
    }, ctrlKey)
    assert(handled, 'Enter was not handled')
  }
  const ready = (count, label) => wait((count, label) =>
    document.querySelectorAll('.neo-draft-image').length === count &&
    document.querySelector('[data-action=composer-primary]:enabled')?.ariaLabel === label &&
    document.querySelector('.neo-delivery-hint')?.textContent.includes(String(count)),
    label + ' hint for ' + count + ' images', count, label)
  const busy = () => wait(() => !!document.querySelector('[data-action=composer-primary][aria-label="停止回合"]') &&
    !document.querySelector('.neo-draft-image'), 'busy composer')
  const request = async n => {
    for (let i = 0; i < 240 && packets.length < n; i++) await delay(50)
    assert.equal(packets.length, n, 'Unexpected model request count')
  }
  const begin = packets.length
  await preference('steer')
  await ui(() => {
    const el = document.querySelector('.session-composer .composer-input')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'Check the ledger')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await wait(() => !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]:enabled'), 'plain send')
  await enter()
  await request(begin + 1)
  await busy()

  // Queue one pure image while the first response is held. The shortcut must
  // work on its first press, without touching the text or resending anything.
  await attach('choose', 'later.png', 'image/png', photos.later)
  await ready(1, '引導目前回合')
  await enter(true)
  await wait(() => document.querySelectorAll('.neo-queue .neo-queued').length === 1 &&
    !document.querySelector('.neo-draft-image'), 'Ctrl+Enter queue of untouched image-only draft')
  assert.equal(packets.length, begin + 1)

  await attach('paste', 'compare.png', 'image/png', photos.compare)
  await ready(1, '引導目前回合')
  await attach('choose', 'more.webp', 'image/webp', photos.more)
  await ready(2, '引導目前回合')
  await enter()
  await busy()
  gates[0].resolve()
  await request(begin + 2)
  assert(packets.at(-1).some(p => p.type === 'text' && p.text.includes('比較原圖')))

  // Reverse the shortcut with no text edit after the successful steer.
  await preference('queue')
  await attach('choose', 'last.png', 'image/png', photos.last)
  await ready(1, '加入下一回合佇列')
  await enter(true)
  await wait(() => !document.querySelector('.neo-draft-image'), 'Ctrl+Enter steer of untouched image-only draft')
  gates[1].resolve()
  await request(begin + 4)
  await wait(() => !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]') &&
    !document.querySelector('.neo-queue .neo-queued'), 'final queue drain')

  const state = await ui(id => window.neo.request('open', { sessionId: id }), sessionId)
  const facts = state.events.map(e => e.fact)
  const admissions = facts.filter(f => f.type === 'input/admitted').slice(1)
  const steers = facts.filter(f => f.type === 'steer/admitted')
  assert.equal(admissions.length, 2)
  assert.equal(admissions[0].text, 'Check the ledger')
  assert.equal(admissions[1].text, '')
  assert.deepEqual(admissions[1].images.map(i => i.sha256), [sha(photos.later)])
  assert.deepEqual(steers.map(f => f.inputId), [admissions[0].inputId, admissions[0].inputId])
  assert.deepEqual(steers.map(f => f.text), ['比較原圖', ''])
  assert.deepEqual(facts.filter(f => f.type === 'steer/applied').flatMap(f => f.steerIds), steers.map(f => f.steerId))
  assert.deepEqual(facts.filter(f => f.type === 'turn/start').slice(1).map(f => f.inputId), admissions.map(f => f.inputId))
  const sent = packets.slice(begin).map(m => Array.isArray(m)
    ? m.filter(p => p.type === 'image_url').map(p => sha(p.image_url.url.split(',')[1])) : [])
  assert.deepEqual(sent, [[], [sha(photos.compare), sha(photos.more)], [sha(photos.last)], [sha(photos.later)]])
  // Keep the model busy and put a new image on the *queue* default. While
  // cancelling, Ctrl+Enter must never silently fall back to an ordinary send.
  await ui(() => {
    const el = document.querySelector('.session-composer .composer-input')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'Hold for stop')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await wait(() => !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]:enabled'), 'stop setup')
  await enter()
  await request(begin + 5)
  await busy()
  await attach('choose', 'unsent.png', 'image/png', photos.last)
  await ready(1, '加入下一回合佇列')
  // A microtask lets React commit the stopping state without yielding to the
  // asynchronous IPC response. Assert the state, not a wall clock delay.
  const intercepted = await ui(async () => {
    const field = document.querySelector('.session-composer .composer-input:enabled')
    const stop = document.querySelector('.neo-stop-link:enabled')
    if (!field || !stop) return 'not ready'
    stop.click()
    await Promise.resolve()
    if (!stop.disabled) return 'not stopping'
    const e = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
    field.dispatchEvent(e)
    return e.defaultPrevented
  })
  assert.equal(intercepted, true)
  await wait(() => document.body.innerText.includes('這次快捷鍵未送出訊息。請確認草稿後再試。') &&
    document.querySelectorAll('.neo-draft-image').length === 1 && !document.querySelector('.neo-queue .neo-queued'),
    'shortcut warning and untouched draft during cancellation')
  gates[4].resolve()
  await wait(() => !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]:enabled'), 'stopped')
  const stopped = await ui(id => window.neo.request('open', { sessionId: id }), sessionId)
  const after = stopped.events.slice(state.events.length).map(e => e.fact)
  assert.deepEqual(after.filter(f => f.type === 'input/admitted').map(f => f.text), ['Hold for stop'])
  assert.equal(after.filter(f => f.type === 'steer/admitted').length, 0)
  assert.equal(after.filter(f => f.type === 'turn/stopped').length, 1)
  assert.equal(packets.length, begin + 5)
  return { inputs: admissions.length, steers: steers.length, lastImages: sent.map(a => a.length), stoppedShortcutBlocked: true }
}

async function run() {
  assert.equal(process.cwd(), folder)
  assert.equal(config, path.join(folder, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(folder, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(folder, 'profile'))
  const { PNG, JPEG, WEBP, startLocalModels } = await import(
    pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('@ih-neo/test-support'))
  )
  const screenshot = nativeImage.createFromBuffer(Buffer.from(PNG, 'base64'))
    .resize({ width: 1162, height: 791 }).toPNG().toString('base64')
  const packets = [], gates = [Promise.withResolvers(), Promise.withResolvers(), null, null, Promise.withResolvers()]
  const peer = await startLocalModels({
    async handleTool({ body }) {
      packets.push(body.messages.at(-1).content)
      const hold = gates[packets.length - 2]
      if (hold) await hold.promise
      return { text: reply }
    },
  })
  const control = {
    protocol: 'openai-completions',
    baseURL: peer.baseUrl,
    apiKeyEnv: 'IH_IMAGE_FIXTURE',
    models: [{ id: 'book', inputModalities: ['text', 'image'] }],
  }
  const llm = { providers: { control }, defaultModel: { provider: 'control', model: 'book' } }
  await fs.mkdir(config)
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { IH_IMAGE_FIXTURE: 'fixture-only' } }), { flag: 'wx' })
  app.once('browser-window-created', (_, win) => {
    win.setOpacity(0)
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      const ui = (fn, ...args) =>
        win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
      const wait = async (fn, label, ...args) => {
        const end = Date.now() + 20000
        do {
          if (await ui(fn, ...args)) return
          await delay(50)
        } while (Date.now() < end)
        throw Error('Missing ' + label)
      }
      const attach = (route, name, type, data) => ui((route, name, type, data) => {
        const editor = document.querySelector('.session-composer .composer-input')
        const transfer = new DataTransfer()
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
        transfer.items.add(new File([bytes], name, { type }))
        const options = { bubbles: true, cancelable: true }
        if (route === 'paste') {
          editor.focus()
          transfer.setData('text/plain', '比較原圖')
          editor.dispatchEvent(new ClipboardEvent('paste', { ...options, clipboardData: transfer }))
        } else if (route === 'drop') {
          editor.dispatchEvent(new DragEvent('drop', { ...options, dataTransfer: transfer }))
        } else {
          const input = document.querySelector('.session-composer input[type=file]')
          input.files = transfer.files
          input.dispatchEvent(new Event('change', options))
        }
      }, route, name, type, data)
      try {
        await wait(() => !!document.querySelector('.session-composer .composer-input:enabled'), 'composer')
        await attach('paste', '貼上.png', 'image/png', screenshot)
        await wait(() => document.querySelector('.neo-draft-image img')?.naturalWidth === 1162 &&
          document.querySelector('.composer-input').value === '比較原圖', 'pasted PNG and text')
        await ui(() => document.querySelector('.neo-open-draft-image').click())
        await wait(() => !!document.querySelector('.neo-original-image code'), 'verified preview digest')
        assert.equal(await ui(() => document.querySelector('.neo-original-image code').textContent), sha(screenshot))
        // A large screenshot and its metadata must fit together even in a
        // narrow window, with the full checksum expanded.
        const [windowWidth, windowHeight] = win.getContentSize()
        const fits = () => {
          const dialog = document.querySelector('.neo-original-image')
          const content = dialog?.querySelector('.settings-dialog-content')
          const image = content?.querySelector('img')
          if (!image?.naturalWidth || !content.querySelector('details[open] code')) return false
          const bounds = image.getBoundingClientRect()
          const below = content.querySelector('p').getBoundingClientRect()
          return bounds.width > 0 && below.top >= bounds.bottom &&
            content.scrollWidth <= content.clientWidth + 1 &&
            dialog.getBoundingClientRect().width <= innerWidth &&
            content.querySelector('code').getBoundingClientRect().bottom <= content.getBoundingClientRect().bottom + 1
        }
        await ui(() => document.querySelector('.neo-original-image summary').click())
        await wait(fits, 'image and metadata stacked without overflow')
        win.setContentSize(680, 510)
        await wait(() => innerWidth <= 700 && innerHeight <= 530, 'compact window')
        await wait(fits, 'image and checksum in compact preview')
        await fs.writeFile(path.join(folder, 'compact.png'), (await win.webContents.capturePage()).toPNG(), { flag: 'wx' })
        win.setContentSize(windowWidth, windowHeight)
        await wait((w) => innerWidth === w, 'original window size', windowWidth)
        await ui(() => document.querySelector('[aria-label="關閉圖片預覽"]').click())
        await wait(() => !document.querySelector('.neo-original-image'), 'preview dismissal')
        await attach('drop', '移除.webp', 'image/webp', WEBP)
        await wait(() => document.querySelectorAll('.neo-draft-image').length === 2, 'dropped WebP')
        await ui(() => document.querySelector('[aria-label="移除圖片 移除.webp"]').click())
        await wait(() => document.querySelectorAll('.neo-draft-image').length === 1, 'attachment removal')
        await attach('choose', '錯誤.jpg', 'image/jpeg', PNG)
        await wait(() => document.body.innerText.includes('INVALID_IMAGE_ATTACHMENT'), 'corrupt attachment rejection')
        assert.equal(await ui(() => document.querySelectorAll('.neo-draft-image').length), 1)
        await attach('choose', '加入.jpg', 'image/jpeg', JPEG)
        await wait(() => document.querySelectorAll('.neo-draft-image').length === 2 &&
          !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]:enabled'), 'valid retry')
        assert.equal(packets.length, 0)
        await ui(() => document.querySelector('[data-action=composer-primary]').click())
        await wait(() => document.querySelector('.timeline-assistant')?.innerText.includes('兩張原圖都已收到。') &&
          !document.querySelector('.neo-draft-image'), 'model reply and cleared drafts')
        const saved = await ui((sessionId) => window.neo.request('open', { sessionId }), sessionId)
        const admissions = saved.events.filter(e => e.fact.type === 'input/admitted')
        assert.equal(admissions.length, 1)
        const images = admissions[0].fact.images
        assert.deepEqual(images.map(r => r.sha256), [sha(screenshot), sha(JPEG)])
        assert.equal(packets.length, 1)
        assert.deepEqual(packets[0].filter(p => p.type === 'image_url').map(p => p.image_url.url),
          ['data:image/png;base64,' + screenshot, 'data:image/jpeg;base64,' + JPEG])
        assert(packets[0].some(p => p.type === 'text' && p.text.includes('比較原圖')))
        // Each new conversation must replace the old attachment controls.
        // A duplicate React key used to leave an extra + button on every switch.
        for (const create of [true, true, false]) {
          await ui((create, sessionId) => {
            const editor = document.querySelector('.session-composer .composer-input')
            editor.dataset.previousEditor = 'true'
            const selector = create ? '.neo-nav-new' : '[data-session-id="' + sessionId + '"]'
            document.querySelector(selector).click()
          }, create, sessionId)
          await wait(() => !!document.querySelector('.session-composer .composer-input:enabled:not([data-previous-editor])') &&
            !!document.querySelector('.session-composer .composer-add:enabled'), 'new conversation editor')
          const counts = await ui(() => ['.composer-add', 'input[type=file]', '.composer-approval-trigger']
            .map(selector => document.querySelectorAll('.session-composer ' + selector).length))
          assert.deepEqual(counts, [1, 1, 1])
        }
        await wait(() => document.querySelector('.timeline-assistant')?.innerText.includes('兩張原圖都已收到。'),
          'original conversation after switching')
        assert.equal(packets.length, 1)
        const resized = width => nativeImage.createFromBuffer(Buffer.from(PNG, 'base64'))
          .resize({ width }).toPNG().toString('base64')
        const sequence = await consecutive({ ui, wait, attach, packets, gates,
          photos: { later: resized(22), compare: resized(30), more: WEBP, last: resized(46) } })
        const proof = { requests: packets.length, switches: 3, sequence, images: images.map(r => [r.mediaType, r.width, r.height]) }
        await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof), { flag: 'wx' })
      } catch (error) {
        const unavailable = await ui(() => document.body.innerText.includes('IMAGE_VALIDATION_UNAVAILABLE')).catch(() => false)
        const line = error.stack?.split('\n').find(l => l.includes('images-native.cjs:'))
        const reason = unavailable ? 'IMAGE_VALIDATION_UNAVAILABLE'
          : error.code === 'ERR_ASSERTION' ? 'Image assertion failed at ' + line
          : error.message.slice(0, 150)
        await fs.writeFile(path.join(folder, 'error.txt'), reason, { flag: 'wx' })
      } finally {
        for (const gate of gates) gate?.resolve()
        await peer.close()
        app.quit()
      }
    })
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
}
run().catch(error => {
  console.error(error.message)
  app.exit(1)
})
