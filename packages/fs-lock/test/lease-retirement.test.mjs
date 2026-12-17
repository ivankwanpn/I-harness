import { expect, it } from 'vitest'
import { LeaseRetirement } from '@ih-neo/fs-lock'

function fakeLease(release = async function () {
  this.held = false
}) {
  return {
    held: true,
    calls: 0,
    async release() {
      this.calls++
      return release.call(this)
    },
  }
}

it('keeps a held original until release succeeds, then retires idempotently', async () => {
  const lease = fakeLease()
  const retirement = new LeaseRetirement(lease)
  expect(retirement.lease).toBe(lease)
  expect(retirement.held).toBe(true)
  expect(retirement.failed).toBe(false)
  expect(retirement.error).toBeUndefined()
  expect(() => retirement.assertSettled()).toThrow('Original workspace lease cleanup unresolved')

  await retirement.release()
  expect(lease.calls).toBe(1)
  expect(lease.held).toBe(false)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(false)
  expect(() => retirement.assertSettled()).not.toThrow()

  await retirement.release()
  await retirement.close()
  expect(lease.calls).toBe(1)
})

it('retries a failed release that still reports the original lease held', async () => {
  const firstFailure = new Error('first close failed')
  const lease = fakeLease(async function () {
    if (this.calls === 1) throw firstFailure
    this.held = false
  })
  const retirement = new LeaseRetirement(lease)

  await expect(retirement.release()).rejects.toBe(firstFailure)
  expect(retirement.held).toBe(true)
  expect(retirement.failed).toBe(true)
  expect(retirement.error).toBe(firstFailure)
  expect(() => retirement.assertSettled()).toThrow()
  expect(lease.calls).toBe(1)

  await retirement.release()
  expect(lease.calls).toBe(2)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(false)
  expect(() => retirement.assertSettled()).not.toThrow()
})

it('does not retry a failed release whose original lease state is uncertain', async () => {
  const lost = new Error('close acknowledgement lost')
  const lease = fakeLease(async function () {
    this.held = false
    throw lost
  })
  const retirement = new LeaseRetirement(lease)

  await expect(retirement.release()).rejects.toBe(lost)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(true)
  expect(retirement.error).toBe(lost)
  expect(() => retirement.assertSettled()).toThrow('Original workspace lease cleanup unresolved')

  await expect(retirement.release()).rejects.toBe(lost)
  await expect(retirement.close()).rejects.toBe(lost)
  expect(lease.calls).toBe(1)
  expect(retirement.failed).toBe(true)
  expect(retirement.error).toBe(lost)
})

it('treats a resolved release that leaves the lease held as a retryable failure', async () => {
  const lease = fakeLease(async function () {
    if (this.calls === 1) return
    this.held = false
  })
  const retirement = new LeaseRetirement(lease)

  const error = await retirement.release().catch((failure) => failure)
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toBe('Ownership lease release left the original lease held')
  expect(retirement.held).toBe(true)
  expect(retirement.failed).toBe(true)
  expect(retirement.error).toBe(error)
  expect(() => retirement.assertSettled()).toThrow()

  await retirement.release()
  expect(lease.calls).toBe(2)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(false)
  expect(() => retirement.assertSettled()).not.toThrow()
})

it('reports externally changed held state without treating an unsettled lease as retired', async () => {
  const lease = fakeLease()
  lease.held = false
  const retirement = new LeaseRetirement(lease)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(false)
  expect(() => retirement.assertSettled()).toThrow()

  await retirement.release()
  expect(lease.calls).toBe(1)
  expect(retirement.held).toBe(false)
  expect(retirement.failed).toBe(false)
  expect(() => retirement.assertSettled()).not.toThrow()
})
