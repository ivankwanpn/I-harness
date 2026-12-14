// One operation per process. Never load native code into the long-running session host.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Dpapi, isPlatformSupported } from '@primno/dpapi'

async function check() {
  const secret = randomBytes(32),
    context = randomBytes(64)
  let sealed, opened
  try {
    sealed = Dpapi.protectData(secret, context, 'CurrentUser')
    opened = Dpapi.unprotectData(sealed, context, 'CurrentUser')
    if (!timingSafeEqual(opened, secret)) throw Error()
  } finally {
    secret.fill(0)
    context.fill(0)
    sealed?.fill(0)
    opened?.fill(0)
  }
}
async function processOne() {
  const request = Buffer.alloc(65 + 16384)
  let size = 0,
    result
  try {
    for await (const part of process.stdin) {
      try {
        if (size + part.length > request.length) throw Error()
        size += part.copy(request, size)
      } finally {
        part.fill(0)
      }
    }
    if (size <= 65 || ![1, 2].includes(request[0]) || (request[0] === 1 && size !== 97)) throw Error()
    const data = request.subarray(65, size),
      context = request.subarray(1, 65)
    result =
      request[0] === 1
        ? Dpapi.protectData(data, context, 'CurrentUser')
        : Dpapi.unprotectData(data, context, 'CurrentUser')
    if (result.length < 1 || result.length > 16384 || (request[0] === 2 && result.length !== 32))
      throw Error()
    await new Promise((resolve, reject) => process.stdout.write(result, (e) => (e ? reject(e) : resolve())))
  } finally {
    request.fill(0)
    result?.fill(0)
  }
}
try {
  if (!isPlatformSupported || process.platform !== 'win32') throw Error()
  if (process.argv[2] === '--self-check') await check()
  else await processOne()
} catch {
  process.exitCode = 1
}
