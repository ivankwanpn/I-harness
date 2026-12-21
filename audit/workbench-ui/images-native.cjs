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
  const packets = []
  const peer = await startLocalModels({
    handleTool({ body }) {
      packets.push(body.messages.at(-1).content)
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
        const proof = { requests: packets.length, switches: 3, images: images.map(r => [r.mediaType, r.width, r.height]) }
        await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof), { flag: 'wx' })
      } catch (error) {
        const unavailable = await ui(() => document.body.innerText.includes('IMAGE_VALIDATION_UNAVAILABLE')).catch(() => false)
        const line = error.stack?.split('\n').find(l => l.includes('images-native.cjs:'))
        const reason = unavailable ? 'IMAGE_VALIDATION_UNAVAILABLE'
          : error.code === 'ERR_ASSERTION' ? 'Image assertion failed at ' + line
          : error.message.slice(0, 150)
        await fs.writeFile(path.join(folder, 'error.txt'), reason, { flag: 'wx' })
      } finally {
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
