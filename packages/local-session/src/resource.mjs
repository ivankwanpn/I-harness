export const localFailure = (code, message) =>
  Object.assign(new Error(message), { code, publicMessage: message })

/** @template {{close():void|Promise<void>}} R @template T @param {R} resource @param {(resource:R)=>T|Promise<T>} task @returns {Promise<T>} */
export async function withResource(resource, task) {
  let failed = false,
    primary
  try {
    return await task(resource)
  } catch (cause) {
    failed = true
    primary = cause
    throw cause
  } finally {
    try {
      await resource.close()
    } catch (cleanup) {
      if (failed)
        throw Object.assign(
          new AggregateError([primary, cleanup], 'Operation and close failed', { cause: primary }),
          { code: 'CLEANUP_FAILED' },
        )
      throw cleanup
    }
  }
}
