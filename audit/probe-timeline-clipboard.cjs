'use strict'
const { app, clipboard } = require('electron')
const assert = require('node:assert/strict')
const { writeFile } = require('node:fs/promises')
const { setTimeout: pause } = require('node:timers/promises')

// Replace both writers before touching either control. No system clipboard I/O.
const writes = []
let rejectNext = true
const fakeWrite = async (text) => {
  if (rejectNext) {
    rejectNext = false
    throw Error('private native failure')
  }
  writes.push(text)
}
clipboard.writeText = fakeWrite
assert.equal(require('electron').clipboard.writeText, fakeWrite)

async function testCopy(contents) {
  const ui = (source) => contents.executeJavaScript(source)
  async function waitFor(expression) {
    const deadline = Date.now() + 12000
    do {
      const result = await ui(expression)
      if (result) return result
      await pause(40)
    } while (Date.now() < deadline)
    throw Error('Waiting for ' + expression)
  }
  await ui(`window.browserWrites = 0
    Object.defineProperty(navigator, 'clipboard', {value: {
      async writeText() {
        window.browserWrites++
        throw new DOMException('Write permission denied.', 'NotAllowedError')
      }
    }})
    void 0`)

  const block = 'document.querySelector(".timeline-code button[aria-busy]")'
  const message = 'document.querySelector(".timeline-assistant .message-actions button")'
  const alert = 'document.querySelector(".timeline-code [role=alert]")?.textContent'
  const original = await waitFor(block + '?.ariaLabel')
  const response = await waitFor(message + '?.ariaLabel')
  assert.ok(await ui('!!document.querySelector(".timeline-code .output-block-notice")'))
  assert.deepEqual(await ui('Object.keys(window.neo.clipboard)'), ['writeText'])
  await assert.rejects(ui('window.neo.request("window/copy-text", {text: 42})'), /INVALID_CLIPBOARD_TEXT/)
  await ui(block + '.click()')
  const failure = await waitFor(alert)
  assert.match(failure, /CLIPBOARD_WRITE_FAILED/)
  assert.doesNotMatch(failure, /private native failure/)
  assert.equal(await ui(block + '.ariaLabel'), original)
  assert.equal(writes.length, 0)

  for (const [button, label] of [[block, original], [message, response]]) {
    await ui(button + '.click()')
    await waitFor(`!${button}.disabled && ${button}.ariaLabel !== ${JSON.stringify(label)}`)
  }
  assert.equal(await ui(alert), undefined)
  return { browserWrites: await ui('window.browserWrites'), writes }
}

app.once('browser-window-created', (_, win) => {
  win.show = () => {}
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', async () => {
    try {
      const result = await testCopy(win.webContents).catch((error) => ({ error: error.stack }))
      await writeFile(process.env.IH_NEO_COPY_RESULT, JSON.stringify(result))
    } finally {
      app.quit()
    }
  })
})
require(process.env.IH_NEO_COPY_MAIN)
