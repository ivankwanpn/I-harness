'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

// Desktop main only. The renderer's remembered mode, a journal entry and a
// copied session name are never proof of a native confirmation. Bind the
// sealed receipt to this profile, physical project and journal generation.
function accessConsent(home, workspaceKey, storage) {
  const directory = path.join(home, 'conversation-consent')
  const generations = new Map()
  function available() {
    return storage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || storage.getSelectedStorageBackend?.() !== 'basic_text')
  }
  function receipt(scope, id, birth) {
    if (!scope || !workspaceKey || typeof id !== 'string' || !id ||
        typeof birth !== 'string' || !/^[a-f0-9]{64}$/.test(birth)) return
    const value = JSON.stringify(['full-access-v1', home, workspaceKey, scope, id, birth])
    const file = path.join(directory, createHash('sha256').update(value).digest('hex'))
    return { file, value }
  }
  return {
    generation: id => generations.get(id) ?? 0,
    confirmed(scope, id, birth) {
      const item = receipt(scope, id, birth)
      try {
        if (!item || !available()) return false
        const stat = fs.lstatSync(item.file)
        return stat.isFile() && stat.size <= 16384 && storage.decryptString(fs.readFileSync(item.file)) === item.value
      } catch {
        return false
      }
    },
    remember(scope, id, birth, generation) {
      const item = receipt(scope, id, birth)
      if (!item || generation !== (generations.get(id) ?? 0)) return false
      const tmp = item.file + '.' + randomUUID()
      try {
        if (!available()) return false
        const sealed = storage.encryptString(item.value)
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
        fs.writeFileSync(tmp, sealed, { flag: 'wx', mode: 0o600, flush: true })
        fs.renameSync(tmp, item.file)
        return true
      } catch {
        try { fs.unlinkSync(tmp) } catch {}
        return false
      }
    },
    forget(scope, id, birth) {
      const item = receipt(scope, id, birth)
      if (!item) return
      generations.set(id, (generations.get(id) ?? 0) + 1)
      try {
        fs.unlinkSync(item.file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    },
  }
}

module.exports = { accessConsent }
