import { stripVTControlCharacters } from 'node:util'
import { readRepeatNotice } from '@ih-neo/local-session'

export const terminalText = (value) =>
  stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

const labels = {
  requesting: 'waiting for model',
  receiving: 'receiving response',
  reasoning: 'reasoning',
  'tool-arguments': 'receiving tool arguments',
  quiet: 'waiting for provider progress',
  'retry-wait': 'provider retry scheduled',
  retrying: 'provider retry started',
}

function commitNotice({ revision, fact }) {
  const event = { type: fact.type, revision }
  if ('start' in fact) event.start = fact.start
  if ('steerId' in fact) event.steerId = fact.steerId
  if ('steerIds' in fact) event.steerIds = fact.steerIds
  if ('asideId' in fact) event.asideId = fact.asideId
  if (fact.type === 'tool/request') event.calls = fact.calls.map(({ id, name }) => ({ id, name }))
  if (fact.type === 'tool/result') {
    event.request = fact.request
    event.callId = fact.callId
    if (fact.errorCode) event.errorCode = fact.errorCode
  }
  if (fact.type === 'turn/failed') {
    event.code = fact.code
    event.component = fact.component ?? 'model'
  }
  return event
}

/** Only public answer text and operation metadata go to live consumers. History owns the replay. */
export function turnOutput({ sessionId, inputId, mode }) {
  const line = (event) => process.stdout.write(JSON.stringify({ sessionId, inputId, ...event }) + '\n')
  const diagnostic = (text) => process.stderr.write(terminalText(text) + '\n')
  let text = ''
  return {
    admitted() {
      if (mode === 'terminal') diagnostic('[session ' + sessionId + ' / input ' + inputId + ']')
    },
    notice(notice) {
      if (notice.type === 'project/instructions') {
        if (mode === 'stream' && notice.inputId === inputId) line(notice)
        return
      }
      if (notice.type === 'model/usage' || notice.type === 'model/usage-unconfirmed') {
        if (notice.inputId === inputId && mode === 'stream') line(notice)
        if (notice.type === 'model/usage-unconfirmed') diagnostic('[usage] ' + notice.code)
        return
      }
      if (notice.type === 'model/size' && notice.inputId === inputId) {
        if (mode === 'stream') line(notice)
        if (mode === 'terminal' && notice.decision === 'blocked')
          diagnostic(
            '[request] blocked · prepared ' +
              (notice.measurement.bodyBytes ?? 'unknown') +
              ' bytes · limit ' +
              notice.maxRequestBytes,
          )
        return
      }
      if (notice.type === 'context/window' && notice.inputId === inputId) {
        const historyWindow = notice.window
        if (mode === 'stream') line(notice)
        if (mode === 'terminal')
          diagnostic(
            '[history] ' +
              historyWindow.includedTurns +
              '/' +
              historyWindow.completedTurns +
              ' completed turns · ' +
              historyWindow.selectedBytes +
              ' bytes' +
              (historyWindow.budgetSource
                ? ' / ' +
                  historyWindow.budgetBytes +
                  ' history bytes (' +
                  historyWindow.budgetSource +
                  ' setting ' +
                  historyWindow.configuredBytes +
                  ')'
                : '') +
              (historyWindow.previousTurn
                ? ' · previous turn r' +
                  historyWindow.previousTurn.end +
                  ' ' +
                  historyWindow.previousTurn.retained
                : '') +
              (historyWindow.fullyRetained || historyWindow.outputReferencesOnly
                ? ''
                : ' · earlier records available via search_history'),
          )
        return
      }
      if (mode === 'json') return
      if (notice.type === 'tool/notice' && notice.inputId === inputId) {
        const repeat = readRepeatNotice(notice.context, notice.request)
        if (repeat) {
          if (mode === 'stream')
            line({
              type: 'tool/notice',
              revision: notice.revision,
              start: notice.start,
              request: notice.request,
              repeat,
            })
          else
            diagnostic(
              '[repeated tool results] ' +
                repeat.tools.join(', ') +
                ' · ' +
                repeat.count +
                ' matching batches',
            )
        }
        return
      }
      if (notice.type === 'fault') {
        const error = notice.error
        if (mode === 'stream' && (!error.inputId || error.inputId === inputId))
          line({ type: 'fault', component: error.component, code: error.code })
        return
      }
      if (notice.type === 'committed') {
        const { fact } = notice.record
        if (fact.inputId !== inputId) return
        if (mode === 'stream') return line(commitNotice(notice.record))
        if (fact.type === 'tool/request') {
          if (text) process.stdout.write('\n')
          text = ''
          diagnostic('[tools] ' + fact.calls.map((call) => call.name).join(', '))
        }
        if (fact.type === 'tool/result' && fact.errorCode)
          diagnostic('[tool ' + fact.callId + '] ' + fact.errorCode)
        return
      }
      if (notice.inputId !== inputId) return
      if (notice.type === 'verification/activity') {
        if (mode === 'stream') line(notice)
        else diagnostic('[verify] ' + notice.stage + ' ' + notice.revision)
        return
      }
      if (notice.type === 'model/activity') {
        if (mode === 'stream')
          line({ type: notice.type, start: notice.start, step: notice.step, phase: notice.phase })
        else diagnostic('[model] ' + labels[notice.phase])
      } else if (notice.type === 'assistant/chunk') {
        if (mode === 'stream')
          line({ type: notice.type, start: notice.start, step: notice.step, text: notice.text })
        else {
          text += notice.text
          process.stdout.write(terminalText(notice.text))
        }
      }
    },
    finish(input, proposal) {
      const result = { sessionId, input, ...(proposal && { proposal }) }
      if (mode === 'stream') return line({ type: 'result', ...result })
      if (mode === 'json') return process.stdout.write(JSON.stringify(result) + '\n')
      if (proposal) diagnostic('[proposal ' + proposal.ref + ' ' + (proposal.revision ?? proposal.code) + ']')
      if (input.status === 'completed') {
        const rest = input.answer.startsWith(text) ? input.answer.slice(text.length) : '\n' + input.answer
        process.stdout.write(terminalText(rest) + '\n')
      } else diagnostic(input.status + ' ' + (input.code ?? ''))
    },
  }
}
