import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { localCommandJournal } from '../src/local-command-journal.mjs'
import { openLocalRunner } from '../src/local-command.mjs'

const privateValue = 'uninspected-fixture-195'
const scripts = [
  () => 'await tools.read_file({path:"private.txt"}); await tools.run_local_command({command:"node marker.cjs"})',
  () => 'const marker = await tools.read_file({path:"marker.txt"}); inspect(marker.content)',
  input => {
    const output = input.find(item => item.type === 'function_call_output' && item.call_id === 'call_1')
    const marker = JSON.parse(output.output).value
    if (typeof marker !== 'string' || !/^\d+\n$/.test(marker)) throw Error('No verified single launch')
    const args = { path: 'report.txt', content: 'verified ' + marker }
    return 'const report = await tools.create_workspace_file(' + JSON.stringify(args) + '); inspect(report.path)'
  },
]

// Feed the shipped Responses parser real SSE events, including reasoning
// items whose pairing with each call must survive a recovery notice.
function respond(res, step, input) {
  const send = frame => res.write('data: ' + JSON.stringify(frame) + '\n\n')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (step < scripts.length) {
    const reason = { type: 'reasoning', id: 'rs_' + step, summary: [] }
    const final = { ...reason, encrypted_content: 'fixture-' + step, status: 'completed' }
    const call = { type: 'function_call', id: 'fc_' + step, call_id: 'call_' + step,
      name: 'run_code', arguments: JSON.stringify({ code: scripts[step](input), timeoutMs: step === 0 ? 3500 : 10000 }),
      status: 'completed' }
    send({ type: 'response.output_item.added', output_index: 0, item: reason })
    send({ type: 'response.output_item.done', output_index: 0, item: final })
    send({ type: 'response.output_item.added', output_index: 1, item: { ...call, status: 'in_progress', arguments: '' } })
    send({ type: 'response.function_call_arguments.done', item_id: call.id, output_index: 1, arguments: call.arguments })
    send({ type: 'response.output_item.done', output_index: 1, item: call })
    send({ type: 'response.completed', response: { status: 'completed', output: [final, call] } })
  } else {
    send({ type: 'response.output_text.delta', delta: 'Verification complete.' })
    send({ type: 'response.completed', response: { status: 'completed' } })
  }
  res.end()
}

it.runIf(['win32', 'linux'].includes(process.platform))(
  'continues a Responses turn after a real foreground PTC timeout without repeating its command', async () => {
    await using scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-ptc-local-'))
    const workspace = path.join(scratch.path, 'project'), home = path.join(scratch.path, 'home')
    const root = path.join(home, 'local-commands')
    await mkdir(workspace)
    await writeFile(path.join(workspace, 'private.txt'), privateValue)
    // Append one timestamp per process startup. The timer is a finite fallback
    // if a platform cannot stop the foreground process with its shell.
    await writeFile(path.join(workspace, 'marker.cjs'), [
      "require('node:fs').appendFileSync('marker.txt', String(Date.now()) + '\\n')",
      'setTimeout(() => {}, 15000)',
    ].join('\n'))
    const packets = [], facts = [], errors = []
    const server = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || !req.url.endsWith('/responses')) throw Error('Unexpected request route')
        const bytes = []
        for await (const part of req) bytes.push(part)
        const { input } = JSON.parse(Buffer.concat(bytes).toString())
        // Snapshot availability at the peer, not just the .end timestamp,
        // which precedes the journal's synchronous durable write.
        const at = Date.now()
        const ended = existsSync(root) && readdirSync(root).some(owner =>
          readdirSync(path.join(root, owner)).some(file => file.endsWith('.end')))
        packets.push({ at, input, ended })
        respond(res, packets.length - 1, input)
      } catch (error) {
        errors.push(error.message)
        if (!res.headersSent) res.writeHead(400)
        res.end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const inputId = 'timeout', finished = Promise.withResolvers()
    let host
    try {
      vi.stubEnv('IH_NEO_BASE_URL', 'http://127.0.0.1:' + server.address().port)
      vi.stubEnv('IH_NEO_MODEL', 'fixture')
      vi.stubEnv('IH_NEO_API_KEY', 'test-only')
      vi.stubEnv('IH_NEO_PROTOCOL', 'responses')
      vi.stubEnv('IH_NEO_DESKTOP_PTC_WRITE_TOOLS', undefined)
      vi.stubEnv('NO_PROXY', '*')
      host = await createDesktopHost({ workspace, home, openLocalRunner }, notice => {
        if (notice.type === 'approval/pending' && notice.item) {
          finished.resolve({ type: 'unexpected-approval', tool: notice.item.tool })
          return
        }
        if (notice.type !== 'committed' || notice.record.fact.inputId !== inputId) return
        const { fact } = notice.record
        facts.push({ at: Date.now(), fact, display: notice.record.program, durationMs: notice.record.durationMs })
        if (['turn/end', 'turn/stopped', 'turn/failed'].includes(fact.type)) finished.resolve(fact)
      })
      const { sessionScope, directoryId } = await host.request('bootstrap')
      const { sessionId } = await host.request('create', { mode: 'workspace' })
      const rpc = (kind, args) => host.request(kind, { sessionId, ...args })
      const { birth, selectionVersion } = await rpc('open')
      await rpc('approval/native-full', { birth, selectionVersion, policy: 'full-access' })
      await rpc('ptc/mode', { enabled: true })
      await rpc('submit', { inputId, mode: 'workspace', approval: 'full-access',
        text: 'Start the fixture once, verify its marker and create the verification report.' })
      const terminal = await finished.promise
      const results = facts.filter(row => row.fact.type === 'tool/result')
      const diagnostic = JSON.stringify({ terminal: terminal.type, code: terminal.code, tool: terminal.tool,
        sent: packets.length, errors, receipts: results.map(r => [r.fact.callId, r.fact.errorCode]) })
      expect(terminal.type, diagnostic).toBe('turn/end')
      expect(packets, diagnostic).toHaveLength(4)
      expect(results.map(r => r.fact.callId)).toEqual(['call_0', 'call_1', 'call_2'])
      const first = results[0].fact
      expect(first.truncated).toBe(false)
      const run = JSON.parse(first.outputPreview)
      const marker = await readFile(path.join(workspace, 'marker.txt'), 'utf8')
      expect(marker).toMatch(/^\d+\n$/)
      expect(await readFile(path.join(workspace, 'report.txt'), 'utf8')).toBe('verified ' + marker)

      const journal = localCommandJournal({ stateRoot: home, scope: sessionScope, directoryId })
      const key = { inputId, start: first.start, request: first.request,
        outerCallId: first.callId, callId: 'ptc:' + run.runId + ':' + run.calls[1].callId }
      let receipt
      await vi.waitFor(async () => {
        receipt = await journal.receipt({ sessionId, birth }, key)
        expect(receipt?.status).toBe('cancelled')
      }, { timeout: 7000 })
      const owners = await readdir(root)
      expect(owners).toHaveLength(1)
      const dir = path.join(root, owners[0])
      expect((await readdir(dir)).filter(file => file.endsWith('.end'))).toEqual([receipt.id + '.end'])
      const evidence = async suffix => JSON.parse(await readFile(path.join(dir, receipt.id + suffix), 'utf8'))
      const admission = await evidence('.json'), end = await evidence('.end')
      const output = (index, packet = packets[index + 1]) => packet.input.find(item =>
        item.type === 'function_call_output' && item.call_id === 'call_' + index)?.output
      const firstOutput = output(0)
      expect(firstOutput).toBeTypeOf('string')
      const projected = JSON.parse(firstOutput.slice(firstOutput.indexOf('{')))
      const t = packets[0].at
      console.info('PTC timeout timeline (ms)', JSON.stringify({
        admission: admission.startedAt - t, marker: Number(marker) - t, end: end.finishedAt - t,
        commit: results[0].at - t, nextRequest: packets[1].at - t, verify: packets[2].at - t, finalRequest: packets[3].at - t,
        localStatus: end.status, cleanup: end.cleanup, exitCode: end.exitCode, resultCode: first.errorCode,
        wireId: first.callId, wireStatus: projected.calls[1].status, wireExit: projected.calls[1].exitCode,
        command: run.calls[1].status, partial: run.partial, elapsed: results[0].durationMs,
        endPresent: packets.slice(1).map(p => p.ended),
        modelHasUnknown: firstOutput.includes('OUTCOME_UNKNOWN'), modelHasTermination: firstOutput.includes('terminated'),
        modelHasTimeout: firstOutput.includes('timeout'), modelHasPrivateRead: firstOutput.includes(privateValue),
      }))
      expect(errors).toEqual([])
      const exitCode = process.platform === 'win32' ? 1 : null
      const stopped = { status: 'cancelled', cleanup: 'terminated', exitCode }
      expect(end).toMatchObject(stopped)
      expect(end.finishedAt).toBeLessThanOrEqual(results[0].at)
      expect(packets.slice(1).map(packet => packet.ended)).toEqual([true, true, true])
      expect(first.errorCode).toBe('PTC_RUN_TIMEOUT')
      expect(first.outcomeUnknown).toBeUndefined()
      expect(run).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: false,
        calls: [{ tool: 'read_file', outcome: { kind: 'success' } },
          { tool: 'run_local_command', status: 'settled', started: true, outcome: { kind: 'success', value: stopped } }] })
      expect(results[0].display.rows[1]).toMatchObject({ tool: 'run_local_command', state: 'cancelled' })
      expect(firstOutput).toContain('PTC_RUN_TIMEOUT')
      expect(firstOutput).not.toContain('OUTCOME_UNKNOWN')
      expect(projected).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: false })
      expect(projected.modelContext?.recovery).toBeUndefined()
      expect(firstOutput).not.toContain(privateValue)
      expect(projected.calls[0]).toEqual({ tool: 'read_file', status: 'success' })
      expect(projected.calls[1]).toEqual({ tool: 'run_local_command', status: 'cancelled',
        cleanup: 'terminated', ...(exitCode !== null && { exitCode }) })
      expect(output(1)).toContain(marker.trim())
      expect(output(2)).toContain('report.txt')
      for (let i = 0; i < 3; i++) {
        expect(output(0, packets[i + 1])).toBe(firstOutput)
        expect(packets[i + 1].input).toContainEqual(expect.objectContaining({
          type: 'reasoning', encrypted_content: 'fixture-' + i,
        }))
        expect(packets[i + 1].input).toContainEqual(expect.objectContaining({
          type: 'function_call', name: 'run_code', call_id: 'call_' + i,
        }))
      }
    } finally {
      await host?.close()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      vi.unstubAllEnvs()
    }
  }, 45000,
)
