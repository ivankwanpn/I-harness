const fs = require('node:fs/promises')
const assert = require('node:assert/strict')

module.exports = async function captureHighlight(win, evalUi, until, selector, destination) {
  const hidden = !win.isVisible()
  try {
    if (hidden) win.showInactive()
    // A hidden native window can return its last composited settings page after the DOM has changed.
    const target = await evalUi(`(() => {
            const mark = document.querySelector(${JSON.stringify(selector)})
            const ctx = document.createElement('canvas').getContext('2d')
            const layers = []
            for (let node = mark; node; node = node.parentElement) layers.push(getComputedStyle(node).backgroundColor)
            for (const color of layers.reverse()) {
              ctx.fillStyle = color
              ctx.fillRect(0, 0, 1, 1)
            }
            return { width: innerWidth, height: innerHeight, box: mark.getBoundingClientRect().toJSON(), rgb: [...ctx.getImageData(0, 0, 1, 1).data] }
          })()`)
    const image = await until(
      async () => {
        let timer
        try {
          const frame = await Promise.race([
            win.webContents.capturePage(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error('Source preview capture did not finish')), 5000)
            }),
          ])
          if (frame.isEmpty()) return
          const pixels = frame.resize({ width: target.width, height: target.height }).toBitmap()
          assert.equal(pixels.length, target.width * target.height * 4)
          const { left, right, top, bottom } = target.box
          let matched = 0,
            sample = 0
          const rgb = target.rgb.slice(0, 3)
          for (let y = Math.ceil(top); y < Math.floor(bottom); y++) {
            for (let x = Math.ceil(left); x < Math.floor(right); x++) {
              const i = (y * target.width + x) * 4
              if (rgb.every((c, k) => Math.abs(c - pixels[i + 2 - k]) <= 7)) matched++
              sample++
            }
          }
          return sample && matched > sample * 0.12 && frame
        } finally {
          clearTimeout(timer)
        }
      },
      'captured native frame contains the source highlight',
      12000,
    )
    await fs.writeFile(destination, image.toPNG())
  } finally {
    if (hidden) win.hide()
  }
}
