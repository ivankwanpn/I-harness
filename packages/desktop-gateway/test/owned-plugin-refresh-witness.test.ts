import {expect,it} from 'vitest'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createFsWatchService} from '@i-harness/fs-watch'
import {createDesktopPlugins} from '../src/plugins.ts'

it('uses the original post-mutation refresh scope to capture current registry inputs',async()=>{
 const root=await mkdtemp(join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT!,'plugin-refresh-witness-')),watch=createFsWatchService(),plugins=createDesktopPlugins(root,{watch});let captured=0
 const observer=plugins.bindRefresh(async()=>{const witness=await plugins.inputsWitness();witness.assertCurrent();captured++})
 try{await plugins.mutate({action:'source/add',source:fileURLToPath(new URL('../../plugin-registry/test/fixtures/marketplace-a',import.meta.url))});expect(captured).toBeGreaterThan(0)}finally{await observer.close();await plugins.close();await watch.close()}
},30000)

it('applies each plugin mutation before the next mutation changes the registry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ih-plugin-refresh-order-'))
  const watch = createFsWatchService()
  const plugins = createDesktopPlugins(root, { watch })
  const source = fileURLToPath(new URL('../../plugin-registry/test/fixtures/marketplace-a', import.meta.url))
  const id = 'Marketplace A__hello'
  const applied: boolean[] = []
  let observer: ReturnType<typeof plugins.bindRefresh> | undefined
  try {
    await plugins.mutate({ action: 'source/add', source })
    await plugins.mutate({ action: 'install', id })
    observer = plugins.bindRefresh(async () => {
      const witness = await plugins.inputsWitness()
      witness.assertCurrent()
      applied.push(witness.inputs.commandDescriptors.some(command => command.name === 'hello'))
    })

    const result = await Promise.allSettled([
      plugins.mutate({ action: 'enable', id }),
      plugins.mutate({ action: 'disable', id }),
    ])

    expect(result).toEqual([
      { status: 'fulfilled', value: { ok: true } },
      { status: 'fulfilled', value: { ok: true } },
    ])
    const enabled = applied.indexOf(true)
    expect(enabled).toBeGreaterThanOrEqual(0)
    expect(applied.slice(enabled + 1)).toContain(false)
    expect(await plugins.commands()).toEqual([])
  } finally {
    await observer?.close()
    await plugins.close()
    await watch.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('drains an admitted live update before closing the registry it reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ih-plugin-refresh-close-'))
  const watch = createFsWatchService()
  const plugins = createDesktopPlugins(root, { watch })
  const source = fileURLToPath(new URL('../../plugin-registry/test/fixtures/marketplace-a', import.meta.url))
  const id = 'Marketplace A__hello'
  const applying = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let observer: ReturnType<typeof plugins.bindRefresh> | undefined
  try {
    await plugins.mutate({ action: 'source/add', source })
    await plugins.mutate({ action: 'install', id })
    observer = plugins.bindRefresh(async () => {
      const snapshot = await plugins.commands()
      if (!snapshot.some(command => command.name === 'hello')) return
      applying.resolve()
      await resume.promise
      const witness = await plugins.inputsWitness()
      witness.assertCurrent()
    })
    const enabling = plugins.mutate({ action: 'enable', id })
    const started = Promise.race([applying.promise, enabling.then(() => { throw Error('Plugin refresh was not observed') })])
    await started
    const closing = plugins.close()
    void closing.catch(() => {})
    await expect(plugins.mutate({ action: 'disable', id })).rejects.toThrow('Plugin registry is closed')
    resume.resolve()
    await expect(enabling).resolves.toEqual({ ok: true })
    await closing
  } finally {
    resume.resolve()
    await observer?.close()
    await plugins.close()
    await watch.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
