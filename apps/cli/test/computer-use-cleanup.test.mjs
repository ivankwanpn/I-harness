import { describe, expect, it } from 'vitest'
import {
  COMPUTER_USE_INPUT_RELEASE_FAILED_MESSAGE,
  closeAskComputerUse,
  formatComputerUseCleanupFailure,
  prepareAskComputerUse,
  reportComputerUseCleanupFailure,
} from '../src/ask/computer-use.mjs'

const INPUT_RELEASE_LINE =
  '[computer-use] cleanup failed: INPUT_RELEASE_FAILED · ' +
  'The Windows worker could not confirm releasing held input during disposal; keys or buttons may remain pressed.'
const GENERIC_LINE =
  '[computer-use] cleanup failed: The computer-use runtime could not be closed cleanly; desktop input state may be unknown.'

function captureStderr() {
  return {
    text: '',
    write(chunk) {
      this.text += chunk
      return true
    },
  }
}

function inputReleaseError() {
  return Object.assign(new Error('RAW_MESSAGE_MUST_NOT_APPEAR'), {
    code: 'INPUT_RELEASE_FAILED',
    cause: { secret: 'RAW_CAUSE_SECRET' },
    arguments: { secret: 'RAW_ARGS_SECRET' },
    publicMessage: 'RAW_PUBLIC_SECRET',
  })
}

/** Mirrors the CLI finally shape so the regression is tested without a PTY. */
async function runAskFinally({ computerUse, primary, stderr }) {
  let failed = false
  try {
    if (primary !== undefined) throw primary
    return 'completed'
  } catch (error) {
    failed = true
    throw error
  } finally {
    await closeAskComputerUse(computerUse, { failed, stderr })
  }
}

describe('computer-use cleanup failure reporting', () => {
  it('formats the exact fixed INPUT_RELEASE_FAILED warning without raw message, cause, args or publicMessage', () => {
    expect(COMPUTER_USE_INPUT_RELEASE_FAILED_MESSAGE).toBe(
      'The Windows worker could not confirm releasing held input during disposal; keys or buttons may remain pressed.',
    )
    const line = formatComputerUseCleanupFailure(inputReleaseError())
    expect(line).toBe(INPUT_RELEASE_LINE)
    expect(line).toContain('INPUT_RELEASE_FAILED')
    expect(line).toMatch(/keys or buttons may remain pressed\.$/)
    for (const secret of [
      'RAW_MESSAGE_MUST_NOT_APPEAR',
      'RAW_CAUSE_SECRET',
      'RAW_ARGS_SECRET',
      'RAW_PUBLIC_SECRET',
    ]) {
      expect(line).not.toContain(secret)
    }
    expect(line.split('\n')).toHaveLength(1)
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/)
  })

  it('formats a fixed generic sanitized line for every other error shape', () => {
    const errors = [
      Object.assign(new Error('RAW_SECRET_MESSAGE'), {
        code: 'SOME_OTHER_CODE',
        cause: 'RAW_SECRET_CAUSE',
        arguments: { secret: 'RAW_SECRET_ARGS' },
        publicMessage: 'RAW_SECRET_PUBLIC',
      }),
      { code: '\u001b[31mEVIL\nCODE\u202e', message: 'RAW_SECRET_MESSAGE' },
      {
        get code() {
          throw new Error('RAW_SECRET_GETTER')
        },
      },
      'INPUT_RELEASE_FAILED',
      null,
      undefined,
    ]
    for (const error of errors) {
      const line = formatComputerUseCleanupFailure(error)
      expect(line).toBe(GENERIC_LINE)
      for (const secret of [
        'RAW_SECRET_MESSAGE',
        'RAW_SECRET_CAUSE',
        'RAW_SECRET_ARGS',
        'RAW_SECRET_PUBLIC',
        'RAW_SECRET_GETTER',
        'EVIL',
      ]) {
        expect(line).not.toContain(secret)
      }
      expect(line.split('\n')).toHaveLength(1)
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/)
    }
  })

  it('writes exactly one sanitized stderr line and tolerates reporting failures', () => {
    const stderr = captureStderr()
    const line = reportComputerUseCleanupFailure(inputReleaseError(), { stderr })
    expect(line).toBe(INPUT_RELEASE_LINE)
    expect(stderr.text).toBe(INPUT_RELEASE_LINE + '\n')
    expect(stderr.text).not.toContain('RAW_')

    const genericStderr = captureStderr()
    expect(
      reportComputerUseCleanupFailure(new Error('RAW_SECRET_MESSAGE'), { stderr: genericStderr }),
    ).toBe(GENERIC_LINE)
    expect(genericStderr.text).toBe(GENERIC_LINE + '\n')

    expect(() =>
      reportComputerUseCleanupFailure(inputReleaseError(), {
        stderr: {
          write() {
            throw new Error('RAW_SECRET_STDERR')
          },
        },
      }),
    ).not.toThrow()
    expect(() => reportComputerUseCleanupFailure(inputReleaseError(), { stderr: null })).not.toThrow()
  })

  it('preserves the original main error while reporting secondary INPUT_RELEASE_FAILED cleanup failure', async () => {
    const primary = Object.assign(new Error('main ask failed'), {
      code: 'MAIN_ASK_FAILED',
      publicMessage: 'The main ask failed.',
    })
    const stderr = captureStderr()
    let closed = 0
    const computerUse = {
      async close() {
        closed += 1
        throw inputReleaseError()
      },
    }
    const result = await runAskFinally({ computerUse, primary, stderr }).catch((error) => error)
    expect(result).toBe(primary)
    expect(result.code).toBe('MAIN_ASK_FAILED')
    expect(closed).toBe(1)
    expect(stderr.text).toBe(INPUT_RELEASE_LINE + '\n')
    expect(stderr.text).not.toContain('RAW_')
  })

  it('reports a generic sanitized secondary cleanup failure and still preserves the main error', async () => {
    const primary = Object.assign(new Error('main ask failed'), { code: 'MAIN_ASK_FAILED' })
    const stderr = captureStderr()
    const closeError = Object.assign(new Error('RAW_CLOSE_SECRET'), {
      code: '\u001b[31mEVIL\n',
      cause: 'RAW_CAUSE_SECRET',
      args: 'RAW_ARGS_SECRET',
    })
    const result = await runAskFinally({
      computerUse: {
        async close() {
          throw closeError
        },
      },
      primary,
      stderr,
    }).catch((error) => error)
    expect(result).toBe(primary)
    expect(stderr.text).toBe(GENERIC_LINE + '\n')
    for (const secret of ['RAW_CLOSE_SECRET', 'RAW_CAUSE_SECRET', 'RAW_ARGS_SECRET', 'EVIL']) {
      expect(stderr.text).not.toContain(secret)
    }
  })

  it('still surfaces close errors on the success path and reports the safe warning', async () => {
    const closeError = inputReleaseError()
    const stderr = captureStderr()
    let closed = 0
    const computerUse = {
      async close() {
        closed += 1
        throw closeError
      },
    }
    await expect(closeAskComputerUse(computerUse, { failed: false, stderr })).rejects.toBe(closeError)
    expect(closed).toBe(1)
    expect(stderr.text).toBe(INPUT_RELEASE_LINE + '\n')
    expect(stderr.text).not.toContain('RAW_')

    const genericError = Object.assign(new Error('RAW_CLOSE_SECRET'), { cause: 'RAW_CAUSE_SECRET' })
    const genericStderr = captureStderr()
    const orchestrated = await runAskFinally({
      computerUse: {
        async close() {
          throw genericError
        },
      },
      primary: undefined,
      stderr: genericStderr,
    }).catch((error) => error)
    expect(orchestrated).toBe(genericError)
    expect(genericStderr.text).toBe(GENERIC_LINE + '\n')
    expect(genericStderr.text).not.toContain('RAW_')
  })

  it('does nothing when close succeeds or no computer-use runtime was prepared', async () => {
    const stderr = captureStderr()
    let closed = 0
    await expect(
      closeAskComputerUse(
        {
          async close() {
            closed += 1
          },
        },
        { failed: true, stderr },
      ),
    ).resolves.toBeUndefined()
    expect(closed).toBe(1)
    await expect(closeAskComputerUse(undefined, { failed: false, stderr })).resolves.toBeUndefined()
    expect(stderr.text).toBe('')
  })

  it('never replaces the primary error when stderr reporting itself fails', async () => {
    const primary = Object.assign(new Error('main ask failed'), { code: 'MAIN_ASK_FAILED' })
    const result = await runAskFinally({
      computerUse: {
        async close() {
          throw inputReleaseError()
        },
      },
      primary,
      stderr: {
        write() {
          throw new Error('RAW_SECRET_STDERR')
        },
      },
    }).catch((error) => error)
    expect(result).toBe(primary)
  })

  it('reports INPUT_RELEASE_FAILED from a prepared runtime close while preserving a main failure', async () => {
    const stderr = captureStderr()
    const closeError = inputReleaseError()
    let closed = 0
    const runtime = {
      enabled: true,
      mode: 'control',
      toolPackage: {
        id: 'computer-use-control',
        workspaceExtension: false,
        tools: [],
        async mount() {
          return { async execute() { return { content: '{}' } } }
        },
      },
      bindImagePublisher() {},
      async close() {
        closed += 1
        throw closeError
      },
    }
    const prepared = await prepareAskComputerUse({
      mode: 'control',
      stdin: { isTTY: true },
      stderr: { isTTY: true, write() {} },
      createRuntime: async () => runtime,
    })
    const primary = Object.assign(new Error('workspace open failed'), { code: 'WORKSPACE_FAILED' })
    const result = await runAskFinally({ computerUse: prepared, primary, stderr }).catch((error) => error)
    expect(result).toBe(primary)
    expect(closed).toBe(1)
    expect(stderr.text).toBe(INPUT_RELEASE_LINE + '\n')
    expect(stderr.text).not.toContain('RAW_')

    await expect(prepared.close()).resolves.toBeUndefined()
    expect(closed).toBe(1)
  })

  it('recognizes the real controlled runtime close rejection for INPUT_RELEASE_FAILED and stays sanitized', async () => {
    let disposeCalls = 0
    const native = {
      async getCapabilities() {
        return {}
      },
      async listApps() {
        return []
      },
      async findApps() {
        return []
      },
      async resolveApp() {
        return {}
      },
      async selectApp() {
        return ''
      },
      async launchApp() {
        return { dispatched: true }
      },
      async listWindows() {
        return []
      },
      async windowSize() {
        return { width: 1, height: 1 }
      },
      async readAccessibility() {
        return { nodes: [] }
      },
      async screenshot() {
        return { attachment: 'unused', width: 1, height: 1 }
      },
      async dispatch() {
        return { dispatched: true }
      },
      async activate() {
        return { dispatched: true }
      },
      async show() {
        return { dispatched: true }
      },
      async dispose() {
        disposeCalls += 1
        throw inputReleaseError()
      },
    }
    const prepared = await prepareAskComputerUse({
      mode: 'control',
      stdin: { isTTY: true },
      stderr: { isTTY: true, write() {} },
      native,
    })
    await expect(prepared.close()).rejects.toMatchObject({ code: 'INPUT_RELEASE_FAILED' })
    expect(disposeCalls).toBe(1)

    const secondaryStderr = captureStderr()
    const preparedForFailure = await prepareAskComputerUse({
      mode: 'control',
      stdin: { isTTY: true },
      stderr: { isTTY: true, write() {} },
      native: {
        ...native,
        async dispose() {
          disposeCalls += 1
          throw inputReleaseError()
        },
      },
    })
    const primary = Object.assign(new Error('main ask failed'), { code: 'MAIN_ASK_FAILED' })
    const result = await runAskFinally({
      computerUse: preparedForFailure,
      primary,
      stderr: secondaryStderr,
    }).catch((error) => error)
    expect(result).toBe(primary)
    expect(secondaryStderr.text).toBe(INPUT_RELEASE_LINE + '\n')
    expect(secondaryStderr.text).not.toContain('RAW_')
  })
})
