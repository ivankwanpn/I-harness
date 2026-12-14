const { closeSync, constants, fstatSync, lstatSync, openSync, readSync } = require('node:fs')

function parseLanguage(bytes) {
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe
  if (wide ? bytes.length % 2 : bytes.some((byte) => byte > 0x7f)) return
  const ini = wide ? bytes.toString('utf16le', 2) : bytes.toString('ascii')
  if (ini.includes('\0')) return

  let inInstall = false
  const fields = new Map()
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inInstall = line === '[Install]'
      if (inInstall && fields.size) return
      continue
    }
    if (!inInstall) continue
    const match = /^(Owner|Language)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    if (fields.has(match[1])) return
    fields.set(match[1], match[2])
  }
  const owner = fields.get('Owner')
  if (owner !== 'I-Harness.Neo.User.v1' && !/^I-Harness\.Test\.[0-9a-f]{32}$/.test(owner)) return
  const language = fields.get('Language')
  if (['zh-Hant', 'zh-Hans', 'en'].includes(language)) return language
}

function readInstallMarker(file) {
  const result = { installed: false, language: 'zh-Hant' }
  if (!file) return result
  try {
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile()) return result
    result.installed = true
    if (before.size > 4096n || before.nlink !== 1n) return result
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      // Windows has no O_NOFOLLOW. Check the opened identity before reading any bytes.
      const opened = fstatSync(fd, { bigint: true })
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) return result
      const bytes = Buffer.alloc(Number(before.size) + 1)
      if (readSync(fd, bytes) === bytes.length - 1)
        result.language = parseLanguage(bytes.subarray(0, -1)) ?? result.language
    } finally {
      closeSync(fd)
    }
  } catch {
    // A missing or unreadable marker must not prevent startup.
  }
  return result
}

module.exports = { readInstallMarker }
