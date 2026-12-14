import { expect, it } from 'vitest'
import { createPackageHost } from '@ih-neo/package-host'

it('shares a dependency in one profile and drains consumers before their provider', async () => {
  const trace = [],
    changes = []
  const profile = createPackageHost(
    [
      {
        id: 'reader',
        requires: ['store'],
        mount(ctx) {
          const store = ctx.get('store')
          ctx.onDispose(() => trace.push('reader down'))
          return () => store.value
        },
      },
      {
        id: 'store',
        mount(ctx) {
          trace.push('store up')
          ctx.onDispose(() => trace.push('store down'))
          return { value: 7 }
        },
      },
      {
        id: 'independent',
        mount() {
          return 42
        },
      },
    ],
    { onChange: (e) => changes.push(e.phase) },
  )
  const [one, two] = await Promise.all([profile.mount('reader'), profile.mount('reader')])
  expect(one).toBe(two)
  expect(one()).toBe(7)
  await expect(profile.unmount('store')).rejects.toMatchObject({ code: 'PACKAGE_IN_USE', packageId: 'store' })
  expect(await profile.mount('independent')).toBe(42)
  await Promise.all([profile.close(), profile.close()])
  expect(trace).toEqual(['store up', 'reader down', 'store down'])
  expect(changes).toContain('mounted')
})

it('stops a pending initializer through its own registered cleanup while another host remains live', async () => {
  const entered = Promise.withResolvers(),
    released = Promise.withResolvers(),
    done = []
  const left = createPackageHost([
    {
      id: 'tool',
      async mount(ctx) {
        ctx.onDispose(() => {
          done.push('early')
          released.resolve()
        })
        entered.resolve()
        await released.promise
        ctx.onDispose(() => done.push('late'))
        return 5
      },
    },
  ])
  const right = createPackageHost([
    {
      id: 'tool',
      mount(ctx) {
        ctx.onDispose(() => done.push('right'))
        return () => 11
      },
    },
  ])
  const pending = left.mount('tool')
  const rejection = expect(pending).rejects.toMatchObject({ code: 'PACKAGE_UNMOUNTED' })
  await entered.promise
  const other = await right.mount('tool')
  await left.close()
  await rejection
  expect(other()).toBe(11)
  expect(done).toEqual(['early', 'late'])
  await right.close()
  expect(done).toEqual(['early', 'late', 'right'])
})

it('keeps failures local and exposes only declared services', async () => {
  const mountFailure = Object.assign(Error('fixture init'), { code: 'STORE_OFFLINE' })
  const released = []
  const host = createPackageHost([
    {
      id: 'a',
      requires: ['b'],
      mount() {
        throw Error('unreachable')
      },
    },
    {
      id: 'b',
      requires: ['a'],
      mount() {
        throw Error('unreachable')
      },
    },
    {
      id: 'missing',
      requires: ['not-installed'],
      mount() {
        throw Error('unreachable')
      },
    },
    {
      id: 'fails',
      mount(ctx) {
        ctx.onDispose(() => released.push('failed'))
        throw mountFailure
      },
    },
    {
      id: 'good',
      mount() {
        return 22
      },
    },
    {
      id: 'other',
      mount(ctx) {
        return ctx.get('good')
      },
    },
  ])
  await expect(host.mount('a')).rejects.toMatchObject({ code: 'PACKAGE_DEPENDENCY_CYCLE' })
  await expect(host.mount('missing')).rejects.toMatchObject({ code: 'PACKAGE_DEPENDENCY_MISSING' })
  await expect(host.mount('fails')).rejects.toMatchObject({
    code: 'PACKAGE_MOUNT_FAILED',
    cause: mountFailure,
  })
  expect(host.state('fails')).toMatchObject({ phase: 'failed', causeCode: 'STORE_OFFLINE' })
  expect(await host.mount('good')).toBe(22)
  await expect(host.mount('other')).rejects.toMatchObject({ code: 'PACKAGE_DEPENDENCY_UNDECLARED' })
  expect(released).toEqual(['failed'])
  await host.close()
})

it('retains a failed release and retries just that effect', async () => {
  let first = 0,
    second = 0
  const error = Object.assign(Error('fixture still open'), { code: 'CLOSE_RETRY' })
  const host = createPackageHost([
    {
      id: 'resource',
      mount(ctx) {
        ctx.onDispose(() => {
          first++
          if (first === 1) throw error
        })
        ctx.onDispose(() => {
          second++
        })
        return true
      },
    },
  ])
  await host.mount('resource')
  await expect(host.close()).rejects.toMatchObject({ code: 'PACKAGE_CLEANUP_FAILED' })
  expect(host.state('resource')).toMatchObject({ phase: 'cleanup-failed', causeCode: 'CLOSE_RETRY' })
  await host.close()
  expect([first, second]).toEqual([2, 1])
})
