import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { startAcpStdio } from '@ih-neo/acp'
import { createSession } from '@ih-neo/sdk'
import { localFailure } from '@ih-neo/local-session'

export const editorHelp = 'ih-neo acp [--workspace DIR] [--ih-profile ID --model ID]'

// Stdout belongs exclusively to ACP. Model and tool output stays inside the
// same CLI path used by the SDK. The editor cannot select a new model or root.
export async function runEditor(args, cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))) {
  let values
  try {
    ;({ values } = parseArgs({
      args,
      options: {
        workspace: { type: 'string' },
        'ih-profile': { type: 'string' },
        model: { type: 'string' },
        help: { type: 'boolean' },
      },
    }))
  } catch {
    throw localFailure('INVALID_ARGUMENT', editorHelp)
  }
  if (values.help)
    return console.log(
      editorHelp + '\nLocal stdio. Text sessions only. External MCP registrations are not accepted.',
    )
  const profile = values['ih-profile'],
    model = values.model
  if (
    (values.workspace !== undefined && !values.workspace.trim()) ||
    (profile !== undefined && !profile.trim()) ||
    (model !== undefined && !model.trim()) ||
    (profile && !model)
  )
    throw localFailure('INVALID_ARGUMENT', editorHelp)
  const connection = startAcpStdio({
    workspace: await realpath(values.workspace ?? process.cwd()),
    openSession({ sessionId, workspace }) {
      const sdk = createSession({
        nodePath: process.execPath,
        cliPath,
        sessionId,
        workspace,
        cooperativeCancel: true,
      })
      return {
        async prompt({ text, signal, emit }) {
          const inputId = randomUUID()
          let lastStep,
            output = '',
            writeError
          const detach = sdk.subscribe(async (event) => {
            if (event.inputId !== inputId || event.type !== 'assistant/chunk' || signal.aborted || writeError)
              return
            if (lastStep !== event.step) {
              lastStep = event.step
              output = ''
            }
            output += event.text
            try {
              await emit(event.text)
            } catch (error) {
              writeError = error
              sdk.cancel(inputId)
            }
          })
          try {
            const { input } = await sdk.send({ inputId, prompt: text, profile, model, signal })
            if (writeError) throw writeError
            if (signal.aborted || ['stopped', 'cancelled'].includes(input.status)) return 'cancelled'
            if (input.status === 'failed' && input.code === 'MODEL_TRUNCATED') return 'max_tokens'
            if (input.status === 'failed' && input.code === 'MODEL_REFUSED') return 'refusal'
            if (input.status !== 'completed')
              throw localFailure('EDITOR_TURN_INCOMPLETE', 'This turn did not complete.')
            if (!output && input.answer) await emit(input.answer)
            return 'end_turn'
          } finally {
            detach()
          }
        },
        dispose: () => sdk.close(),
      }
    },
  })
  const stop = () => {
    void connection.dispose().catch(() => {})
  }
  process.once('SIGINT', stop)
  try {
    await connection.done
  } finally {
    process.off('SIGINT', stop)
    await connection.dispose()
  }
}
