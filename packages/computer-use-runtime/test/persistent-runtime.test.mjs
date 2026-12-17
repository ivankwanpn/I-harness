import { mkdtempDisposable, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  COMPUTER_USE_EXTENSION_DESCRIPTION,
  COMPUTER_USE_EXTENSION_LABEL,
  createDesktopComputerUseRuntime,
  createFileComputerUseGrantStore,
  normalizeSavedDecision,
  parseComputerUseGrantFile,
  serializeComputerUseGrantFile,
} from '../src/index.ts'
import { createReadOnlyFakeNative, makeScope, toolContext } from './helpers.mjs'

async function scratch() {
  const directory = await mkdtempDisposable(path.join(tmpdir(), 'neo-cua-grants-'))
  onTestFinished(() => directory.remove())
  return directory.path
}

const savedAllow = Object.freeze({
  id: 'app-demo',
  name: 'Demo',
  decision: 'allow',
  attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
})

function mount(runtime) {
  const kit = makeScope()
  return runtime.toolPackage.mount(kit.scope).then((service) => ({ service, kit }))
}

const observe = (service, args, context) => service.execute('cua_observe', args, context)

function parse(output) {
  return JSON.parse(output.content)
}

it('round-trips versioned grants atomically and leaves no temp files', async () => {
  const root = await scratch()
  const file = path.join(root, 'computer-use', 'grants.json')
  const store = createFileComputerUseGrantStore(file)
  expect(await store.load()).toEqual({ decisions: [], status: 'missing' })

  await store.save([savedAllow])
  expect(await store.load()).toEqual({ decisions: [savedAllow], status: 'ok' })
  const raw = JSON.parse(await readFile(file, 'utf8'))
  expect(raw).toEqual({ version: 1, decisions: [savedAllow] })
  expect(await readdir(path.dirname(file))).toEqual(['grants.json'])

  const savedDeny = { ...savedAllow, decision: 'deny' }
  // Concurrent saves serialize; the last requested write wins without corruption.
  await Promise.all([store.save([savedDeny]), store.save([savedAllow]), store.save([savedDeny])])
  expect(await store.load()).toEqual({ decisions: [savedDeny], status: 'ok' })
  expect((await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it('rejects malformed saved decisions and fails closed on corrupt or unknown-version files', async () => {
  expect(normalizeSavedDecision(savedAllow)).toEqual(savedAllow)
  for (const invalid of [
    null,
    {},
    { id: '', name: 'Demo', decision: 'allow' },
    { id: 'app', name: 'Demo', decision: 'ask' },
    { id: 'app', name: 'Demo', decision: 'allow', code: 'rm -rf' },
    { id: 'app', name: 'Demo\n2', decision: 'allow' },
    { id: 'app', name: 'Demo', decision: 'allow', attributes: { executable: [1] } },
    { id: 'app', name: 'Demo', decision: 'allow', attributes: { secret: ['x'] } },
    { id: 'app', name: 'Demo', decision: 'allow', attributes: { executable: ['a\u0000b'] } },
  ]) {
    expect(normalizeSavedDecision(invalid)).toBeUndefined()
  }
  expect(() => serializeComputerUseGrantFile([{ id: 'app', name: 'Demo', decision: 'allow', extra: true }])).toThrow()

  for (const bad of [
    '{broken',
    '[]',
    'null',
    JSON.stringify({ version: 2, decisions: [savedAllow] }),
    JSON.stringify({ version: 1, decisions: [savedAllow], extra: true }),
    JSON.stringify({ version: 1, decisions: [{ ...savedAllow, code: 'eval' }] }),
    JSON.stringify({ version: 1, decisions: 'nope' }),
  ]) {
    expect(parseComputerUseGrantFile(bad), bad).toEqual({ decisions: [], status: 'corrupt' })
  }
  expect(parseComputerUseGrantFile(JSON.stringify({ version: 1, decisions: [] }))).toEqual({
    decisions: [],
    status: 'ok',
  })

  const root = await scratch()
  const file = path.join(root, 'grants.json')
  await writeFile(file, '{"version":1,"decisions":[')
  const store = createFileComputerUseGrantStore(file)
  expect(await store.load()).toEqual({ decisions: [], status: 'corrupt' })

  // A write failure propagates and cleans its temp file; it never replaces the file.
  const blocked = path.join(root, 'blocked', 'grants.json')
  await mkdir(blocked, { recursive: true })
  const failing = createFileComputerUseGrantStore(blocked)
  await expect(failing.save([savedAllow])).rejects.toThrow()
  expect((await readdir(path.dirname(blocked))).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it('maps every exact operator decision and only remembers after a durable save', async () => {
  const root = await scratch()
  const file = path.join(root, 'computer-use', 'grants.json')
  const fake = createReadOnlyFakeNative()
  fake.state.hooks.resolveApp = {
    impl: (selector) =>
      selector === 'Notes'
        ? { id: 'app-notes', name: 'Notes', attributes: { executable: ['C:\\fixture\\notes.exe'] } }
        : fake.state.selector,
  }
  const prompts = []
  let reply = 'allow'
  const runtime = await createDesktopComputerUseRuntime({
    native: fake.native,
    grants: file,
    presentApplicationDecision: async (request) => {
      prompts.push(request)
      if (reply instanceof Error) throw reply
      return typeof reply === 'function' ? reply(request) : reply
    },
  })
  expect(runtime.toolPackage.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe'])
  expect(runtime.toolPackage.defaultEnabled).toBe(false)
  expect(runtime.toolPackage.label).toBe(COMPUTER_USE_EXTENSION_LABEL)
  expect(runtime.toolPackage.description).toBe(COMPUTER_USE_EXTENSION_DESCRIPTION)
  expect(runtime.getGrantStatus()).toBe('missing')
  expect(fake.state.calls).toHaveLength(0)
  expect(prompts).toHaveLength(0)

  const { service, kit } = await mount(runtime)
  const context = toolContext('conv-1')
  reply = 'allow'
  const once = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(once.errorCode).toBeUndefined()
  expect(parse(once).name).toBe('Demo')
  // The presenter only receives sanitized display fields plus opaque correlation ids.
  expect(Object.keys(prompts[0]).sort()).toEqual(['executablePaths', 'name', 'requestId', 'sessionId'])
  expect(prompts[0]).toMatchObject({
    name: 'Demo',
    executablePaths: ['C:\\fixture\\demo.exe'],
    sessionId: 'conv-1',
  })
  expect(prompts[0].requestId).toMatch(/^[0-9a-f-]{36}$/)
  expect(JSON.stringify(prompts[0])).not.toContain('DEMO.AUMID')
  // Non-remember allow is session-only: no file is written and a new runtime asks again.
  expect(runtime.getGrantStatus()).toBe('missing')
  await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(prompts).toHaveLength(1)

  reply = 'allow-always'
  const always = await observe(service, { action: 'getApp', selector: 'Notes' }, context)
  expect(always.errorCode).toBeUndefined()
  expect(prompts).toHaveLength(2)
  expect(runtime.getGrantStatus()).toBe('ok')
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  expect(persisted).toEqual({
    version: 1,
    decisions: [
      {
        id: 'app-notes',
        name: 'Notes',
        decision: 'allow',
        attributes: { executable: ['C:\\fixture\\notes.exe'] },
      },
    ],
  })
  await unmount(kit)

  // A fresh runtime with a presenter that must never run reuses the saved allow.
  let unexpected = 0
  let coldReply = 'dismissed'
  const coldFake = createReadOnlyFakeNative()
  coldFake.state.hooks.resolveApp = fake.state.hooks.resolveApp
  const cold = await createDesktopComputerUseRuntime({
    native: coldFake.native,
    grants: file,
    presentApplicationDecision: async () => {
      unexpected += 1
      return coldReply
    },
  })
  expect(cold.getGrantStatus()).toBe('ok')
  const coldSession = await mount(cold)
  const reused = await observe(coldSession.service, { action: 'getApp', selector: 'Notes' }, toolContext('conv-2'))
  expect(reused.errorCode).toBeUndefined()
  expect(unexpected).toBe(0)

  // revoke drops the conversation's in-memory grant but keeps persisted decisions.
  cold.revoke()
  const dismissed = await observe(coldSession.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-2'))
  expect(dismissed.errorCode).toBe('APP_APPROVAL_DISMISSED')
  expect(unexpected).toBe(1)

  // Exact deny / deny-always / invalid values.
  coldReply = 'deny'
  const denied = await observe(coldSession.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-2'))
  expect(denied.errorCode).toBe('APP_ACCESS_DENIED')
  expect(unexpected).toBe(2)
  coldReply = 'deny-always'
  const deniedAlways = await observe(
    coldSession.service,
    { action: 'getApp', selector: 'Demo' },
    toolContext('conv-2'),
  )
  expect(deniedAlways.errorCode).toBe('APP_ACCESS_DENIED')
  expect(unexpected).toBe(3)
  const afterDeny = JSON.parse(await readFile(file, 'utf8'))
  expect(afterDeny.decisions).toContainEqual({
    id: 'app-demo',
    name: 'Demo',
    decision: 'deny',
    attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
  })

  coldReply = new Error('presenter exploded with secret')
  const thrown = await observe(coldSession.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-2'))
  expect(thrown.errorCode).toBe('APP_ACCESS_DENIED')
  expect(thrown.content).not.toContain('secret')
  coldReply = 'remember'
  const invalid = await observe(coldSession.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-2'))
  expect(invalid.errorCode).toBe('APP_ACCESS_DENIED')

  await Promise.all([unmount(coldSession.kit), runtime.close(), cold.close()])
  await runtime.close()
  expect(fake.state.disposeCalls).toBe(1)
  expect(coldFake.state.disposeCalls).toBe(1)
})

it('degrades remember answers that cannot be durably written and ignores corrupt saved files', async () => {
  const root = await scratch()
  const fake = createReadOnlyFakeNative()
  let reply = 'allow-always'
  let prompts = 0
  const failing = {
    load: async () => ({ decisions: [], status: 'missing' }),
    save: async () => {
      throw Error('disk full')
    },
  }
  const runtime = await createDesktopComputerUseRuntime({
    native: fake.native,
    grants: failing,
    presentApplicationDecision: async () => {
      prompts += 1
      return reply
    },
  })
  const { service, kit } = await mount(runtime)
  const context = toolContext('conv-1')
  const allowed = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  // The user allowed access, but the durable write failed: allow only this session.
  expect(allowed.errorCode).toBeUndefined()
  expect(prompts).toBe(1)
  expect(runtime.getGrantStatus()).toBe('missing')
  await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(prompts).toBe(1)
  runtime.revoke()
  reply = 'deny-always'
  const denied = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(denied.errorCode).toBe('APP_ACCESS_DENIED')
  expect(prompts).toBe(2)
  // deny-always could not be saved, so the next attempt asks again (fail closed).
  reply = 'deny'
  await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(prompts).toBe(3)
  await unmount(kit)
  await runtime.close()

  // Corrupt content is ignored: no saved allow survives, and an explicit new
  // remember decision replaces it with a valid versioned document.
  const file = path.join(root, 'grants.json')
  await writeFile(file, JSON.stringify({ version: 1, decisions: [{ ...savedAllow, code: 'evil' }] }))
  let corruptedPrompts = 0
  reply = 'deny'
  const corrupt = await createDesktopComputerUseRuntime({
    native: fake.native,
    grants: file,
    presentApplicationDecision: async () => {
      corruptedPrompts += 1
      return reply
    },
  })
  expect(corrupt.getGrantStatus()).toBe('corrupt')
  const corrupted = await mount(corrupt)
  await observe(corrupted.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-3'))
  expect(corruptedPrompts).toBe(1)
  reply = 'allow-always'
  await observe(corrupted.service, { action: 'getApp', selector: 'Demo' }, toolContext('conv-3'))
  expect(corruptedPrompts).toBe(2)
  expect(corrupt.getGrantStatus()).toBe('ok')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, decisions: [savedAllow] })
  await unmount(corrupted.kit)
  await corrupt.close()
})

async function unmount(kit) {
  await Promise.all(kit.disposers.map((release) => release()))
}
