export function isValidContextRetry(contextRetry: unknown, purpose: unknown): boolean {
  return contextRetry === undefined || (contextRetry === 1 && purpose === 'turn')
}

export function assertContextRetry(contextRetry: unknown, purpose: unknown): void {
  if (!isValidContextRetry(contextRetry, purpose)) {
    throw Object.assign(Error('Invalid model usage context retry.'), { code: 'MODEL_USAGE_INVALID' })
  }
}
