import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { types } from 'node:util'
import { dpapi, maxWrappedBytes } from './dpapi.mjs'
import {
  assertFile, assertTree, fileIdentity, generationTree, readFile, requireValid, sameFile, vaultLocation, writeAtomic,
} from './files.mjs'

const opaqueId = /^[0-9a-f]{64}$/
const seriesName = /^s-([0-9a-f]{64})\.bin$/
const keyName = 'generation.key'
const secretLength = 32
const ivLength = 12
const tagLength = 16
const keyMagic = Buffer.from('NCK1')
const recordMagic = Buffer.from('NCC1')
const keyHeaderLength = keyMagic.length + 1
const privateFile = 1
const currentUser = 2
const hostProtector = 3
const maxKeyFile = keyHeaderLength + secretLength + maxWrappedBytes

function opaqueError() {
  return Object.assign(new Error('Checkpoint vault unavailable'), { code: 'ERR_CHECKPOINT_VAULT' })
}

function validateId(value) {
  requireValid(typeof value === 'string' && value.length === 64 && opaqueId.test(value))
}

function domain(label) {
  return Buffer.from('ih-neo/cache-checkpoints/v1/' + label + '\0')
}

const keyCheck = domain('generation-key-check')
const hmacKey = domain('series-hmac-key')
const aesKey = domain('series-aes-key')
const associatedData = domain('baseline')

function derive(secret, label, context, ...extra) {
  const hmac = createHmac('sha256', secret).update(label).update(context)
  for (const bytes of extra) hmac.update(bytes)
  return hmac.digest()
}

function cryptBaseline(secret, context, bytes, encrypt) {
  const key = derive(secret, aesKey, context)
  try {
    const aad = Buffer.concat([associatedData, recordMagic, context])
    if (encrypt) {
      const iv = randomBytes(ivLength)
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength })
      cipher.setAAD(aad)
      const ciphertext = cipher.update(bytes)
      const final = cipher.final()
      return Buffer.concat([recordMagic, iv, cipher.getAuthTag(), ciphertext, final])
    }
    const tagOffset = recordMagic.length + ivLength
    const bodyOffset = tagOffset + tagLength
    requireValid(bytes.length >= bodyOffset && bytes.subarray(0, recordMagic.length).equals(recordMagic))
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(recordMagic.length, tagOffset), {
      authTagLength: tagLength,
    })
    decipher.setAAD(aad)
    decipher.setAuthTag(bytes.subarray(tagOffset, bodyOffset))
    const plaintext = decipher.update(bytes.subarray(bodyOffset))
    try {
      return Buffer.concat([plaintext, decipher.final()])
    } finally {
      plaintext.fill(0)
    }
  } finally {
    key.fill(0)
  }
}

function selectProtection(protector) {
  if (protector === undefined) {
    if (process.platform === 'win32') return { mode: currentUser }
    return { mode: privateFile }
  }
  const { protect, unprotect } = protector
  requireValid(typeof protect === 'function' && typeof unprotect === 'function')
  return { mode: hostProtector, protect: protect.bind(protector), unprotect: unprotect.bind(protector) }
}

async function transform(protection, wrap, bytes, context) {
  let result
  const input = Buffer.from(bytes)
  try {
    if (protection.mode === currentUser) {
      result = await dpapi(wrap, context.bytes, input)
    } else {
      const callback = wrap ? protection.protect : protection.unprotect
      result = await callback(input, context.publicContext)
    }
    requireValid(types.isUint8Array(result))
    requireValid(wrap ? result.length > 0 && result.length <= maxWrappedBytes : result.length === secretLength)
    const output = Buffer.from(result)
    if (wrap && output.includes(bytes)) {
      output.fill(0)
      throw new Error()
    }
    return output
  } finally {
    input.fill(0)
    if (types.isUint8Array(result)) Uint8Array.prototype.fill.call(result, 0)
  }
}

async function makeKeyFile(protection, context, secret) {
  const header = Buffer.concat([keyMagic, Buffer.of(protection.mode)])
  const payload = protection.mode === privateFile ? secret : await transform(protection, true, secret, context)
  if (protection.mode !== privateFile) {
    const recovered = await transform(protection, false, payload, context)
    try {
      requireValid(timingSafeEqual(secret, recovered))
    } finally {
      recovered.fill(0)
    }
  }
  const check = derive(secret, keyCheck, context.bytes, header, payload)
  return Buffer.concat([header, check, payload])
}

async function unwrapKey(protection, context, bytes) {
  let secret
  try {
    const header = bytes.subarray(0, keyHeaderLength)
    const check = bytes.subarray(keyHeaderLength, keyHeaderLength + secretLength)
    const payload = bytes.subarray(keyHeaderLength + secretLength)
    requireValid(header.subarray(0, keyMagic.length).equals(keyMagic) && header[keyMagic.length] === protection.mode)
    requireValid(check.length === secretLength && payload.length > 0)
    if (protection.mode === privateFile) {
      requireValid(payload.length === secretLength)
      secret = Buffer.from(payload)
    } else {
      secret = await transform(protection, false, payload, context)
    }
    const expected = derive(secret, keyCheck, context.bytes, header, payload)
    requireValid(timingSafeEqual(check, expected))
    return secret
  } catch (error) {
    secret?.fill(0)
    throw error
  }
}

export function createCheckpointVault(options) {
  try {
    return openVault(options)
  } catch {
    throw opaqueError()
  }
}

function openVault({ directory, scope, protector }) {
  validateId(scope)
  const root = vaultLocation(directory)
  const protection = selectProtection(protector)
  let closed = false
  let cachedKey
  let cacheRevision = Symbol()

  function clearCachedKey() {
    cachedKey?.secret.fill(0)
    cachedKey?.bytes.fill(0)
    cachedKey = undefined
    cacheRevision = Symbol()
  }

  const ensureOpen = () => requireValid(!closed)
  const operation = callback => async (...args) => {
    try {
      ensureOpen()
      return await callback(...args)
    } catch {
      clearCachedKey()
      throw opaqueError()
    }
  }

  async function locate(generation, create) {
    validateId(generation)
    const publicContext = Object.freeze({ scope, generation })
    // Decoding validated IDs gives fixed 32-byte fields for every domain.
    const bytes = Buffer.from(scope + generation, 'hex')
    const location = await generationTree(root, scope, generation, create)
    return { ...location, context: { bytes, publicContext }, keyPath: path.join(location.directory, keyName) }
  }

  async function useExisting(location, callback) {
    const { keyPath, context, tree } = location
    const revision = cacheRevision
    const record = await readFile(tree, keyPath, maxKeyFile)
    requireValid(record)
    const { bytes, identity } = record
    async function revalidate() {
      await assertTree(tree)
      await assertFile(keyPath, identity)
      ensureOpen()
    }
    let secret
    let fillRevision
    try {
      ensureOpen()
      if (protection.mode !== privateFile && revision === cacheRevision) {
        if (cachedKey && sameFile(cachedKey.identity, identity)
            && cachedKey.context.equals(context.bytes) && cachedKey.bytes.equals(bytes)) {
          // An operation owns its copy so eviction cannot wipe it mid-use.
          secret = Buffer.from(cachedKey.secret)
        } else {
          clearCachedKey()
          fillRevision = cacheRevision
        }
      }
      secret ??= await unwrapKey(protection, context, bytes)
      await revalidate()
      // An unwrap that overlapped eviction, discard, or closure cannot refill the cache.
      if (fillRevision === cacheRevision) {
        cachedKey = { identity, context: context.bytes, bytes: Buffer.from(bytes), secret: Buffer.from(secret) }
      }
      return await callback(secret, revalidate)
    } finally {
      secret?.fill(0)
      bytes.fill(0)
    }
  }

  async function useSeries(generation, series, callback) {
    validateId(series)
    const location = await locate(generation)
    const context = Buffer.concat([location.context.bytes, Buffer.from(series, 'hex')])
    const target = path.join(location.directory, 's-' + series + '.bin')
    return useExisting(location, (secret, revalidate) => callback(location, target, secret, context, revalidate))
  }

  return Object.freeze({
    provision: operation(async generation => {
      const location = await locate(generation, true)
      if (!location.created) return useExisting(location, () => {})
      ensureOpen()
      const secret = randomBytes(secretLength)
      let bytes
      try {
        bytes = await makeKeyFile(protection, location.context, secret)
        const beforePublish = async () => {
          await assertTree(location.tree)
          ensureOpen()
        }
        await beforePublish()
        await writeAtomic(location, location.keyPath, bytes, undefined, beforePublish)
      } finally {
        bytes?.fill(0)
        secret.fill(0)
      }
    }),

    seriesKey: operation((generation, series) => useSeries(generation, series, (_location, _target, secret, context) => {
      return derive(secret, hmacKey, context)
    })),

    read: operation((generation, series) => useSeries(generation, series, async (location, target, secret, context, revalidate) => {
      const record = await readFile(location.tree, target)
      await revalidate()
      return record && cryptBaseline(secret, context, record.bytes, false)
    })),

    replace: operation(async (generation, series, bytes) => {
      requireValid(types.isUint8Array(bytes))
      const baseline = Buffer.from(bytes)
      try {
        await useSeries(generation, series, async (location, target, secret, context, revalidate) => {
          const expected = await fileIdentity(target)
          const ciphertext = cryptBaseline(secret, context, baseline, true)
          await writeAtomic(location, target, ciphertext, expected, revalidate)
        })
      } finally {
        baseline.fill(0)
      }
    }),

    discard: operation(async generation => {
      const location = await locate(generation)
      if (!(await fileIdentity(location.keyPath))) {
        await assertTree(location.tree)
        await assertFile(location.keyPath, undefined)
        ensureOpen()
        clearCachedKey()
        return
      }
      await useExisting(location, async (secret, revalidate) => {
        await revalidate()
        await unlink(location.keyPath)
        clearCachedKey()
        await assertTree(location.tree)
        for (const name of await readdir(location.directory)) {
          const match = name.length === 70 && seriesName.exec(name)
          if (!match) continue
          const context = Buffer.concat([location.context.bytes, Buffer.from(match[1], 'hex')])
          const filename = path.join(location.directory, name)
          let record
          try {
            record = await readFile(location.tree, filename)
            if (!record) continue
            cryptBaseline(secret, context, record.bytes, false).fill(0)
          } catch {
            // Leave entries whose identity or authentication cannot be verified.
            continue
          }
          await assertTree(location.tree)
          await assertFile(location.keyPath, undefined)
          await assertFile(filename, record.identity)
          await unlink(filename)
        }
      })
    }),

    close() {
      closed = true
      clearCachedKey()
    },
  })
}
