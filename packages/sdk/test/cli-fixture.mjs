// Synthetic subprocess. No model, workspace or session store.
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const [command, ...args] = process.argv.slice(2)
const string = { type: 'string' }
const boolean = { type: 'boolean' }
const { values } = parseArgs({
  args,
  options: {
    workspace: string,
    session: string,
    'input-id': string,
    model: string,
    'ih-profile': string,
    'stream-json': boolean,
    json: boolean,
    events: boolean,
    limit: string,
    before: string,
  },
})
const sessionId = values.session
const inputId = values['input-id']
const parts = []
for await (const part of process.stdin) parts.push(part)
const prompt = Buffer.concat(parts).toString('utf8')
const output = (record) => process.stdout.write(JSON.stringify({ sessionId, ...record }) + '\n')

async function cooperate() {
  if (!process.send || !args.includes('--input-id=' + inputId)) throw Error('Missing IPC or named ID')
  const ready = { type: 'ih-neo/ready', inputId }
  const requested = Promise.withResolvers()
  let listening = false
  const received = []
  const onMessage = (value) => {
    received.push({ listening, value })
    requested.resolve()
  }
  process.on('message', onMessage)
  const guard = setTimeout(() => requested.reject(Error('No cancellation')), 3000)
  try {
    if (prompt === 'before-ready' || prompt === 'never-ready') {
      process.send({ type: 'other', inputId })
      process.send({ ...ready, inputId: inputId + 'x' })
      await delay(60)
    }
    if (prompt !== 'never-ready') {
      listening = true
      process.send(ready)
      process.send(ready)
    }
    if (prompt === 'disconnect') process.disconnect()
    output({ type: 'model/activity', inputId, start: 2, step: 2, phase: 'requesting' })
    if (prompt === 'disconnect') {
      await delay(30)
      process.exitCode = 130
      return
    }
    if (prompt !== 'normal') await requested.promise
    await delay(30)
    const completed = prompt === 'normal' || prompt === 'raced'
    const input = completed ? { inputId, status: 'completed', answer: 'done' } : { inputId, status: 'stopped' }
    output({ type: completed ? 'turn/end' : 'turn/stopped', inputId, revision: 3, start: 2 })
    if (prompt === 'no-final') {
      await delay(3000)
      return
    }
    if (prompt === 'wrong-receipt') input.inputId = 'another'
    output({ type: 'result', inputId, input, received })
    process.exitCode = completed || prompt === 'wrong-exit' ? 0 : 130
  } finally {
    clearTimeout(guard)
    process.off('message', onMessage)
  }
}

if (command !== 'ask' && process.send) throw Error('Unexpected IPC for passive read')
if (command === 'ask' && values['stream-json']) {
  if (inputId.startsWith('coop=')) {
    await cooperate()
  } else if (inputId === 'refuse') {
    process.stderr.write('noise'.repeat(100_000) + '\nINPUT_ID_CONFLICT · synthetic detail\n')
    process.exitCode = 1
  } else if (inputId === 'wait') {
    const timer = setTimeout(() => { process.exitCode = 1 }, 10_000)
    process.once('SIGINT', () => {
      clearTimeout(timer)
      output({ type: 'result', inputId, input: { inputId, status: 'stopped' } })
      process.exitCode = 130
    })
    output({ type: 'model/activity', inputId, start: 2, step: 2, phase: 'requesting' })
  } else {
    const chunk = Buffer.from(JSON.stringify({ sessionId, inputId, type: 'assistant/chunk', text: '模擬' }))
    const split = chunk.indexOf('模') + 1
    process.stdout.write(chunk.subarray(0, split))
    process.stdout.write(chunk.subarray(split))
    process.stdout.write('\n')
    output({
      inputId, type: 'result',
      input: { inputId, status: 'completed', answer: prompt },
      received: [values.workspace, values.model, values['ih-profile'], process.env.SDK_FIXTURE],
    })
  }
} else if (command === 'history' && values.events && values.json && !prompt) {
  output({
    events: [{ revision: 1, fact: { type: 'input/admitted', inputId: 'one', text: '第一筆' } }],
    nextBefore: null, headRevision: 3,
  })
} else if (command === 'usage' && values.json && !prompt) {
  output({ usage: { attempts: 1, totalTokens: 30, cacheHitRate: null, models: [] } })
} else {
  process.exitCode = 2
}
