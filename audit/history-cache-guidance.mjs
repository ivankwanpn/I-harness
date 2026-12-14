import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { capturePeer, environment, json, sha } from './active-turn-fixture.mjs'

const exec = promisify(execFile)
const arrayBytes = (messages) => Buffer.byteLength(JSON.stringify(messages))
const textSection = (messages) => ({
  messages: messages.length,
  jsonBytes: arrayBytes(messages),
  imageReferences: 0,
  imageBytes: 0,
})
const first = 'QA-GUIDE-ALPHA-69'
const changed = 'QA-GUIDE-BETA-74'
const id = 'guide-offset'
const historyBytes = 4200
const steps = [
  ...Array.from({ length: 7 }, (_, i) => `guide-seed-${i}`),
  'guide-warm-a',
  'guide-warm-b',
  'guide-unchanged',
  'guide-changed',
]
const answer = (label) =>
  label.startsWith('guide-seed') ? `${label}\n` + (sha(label) + '\n').repeat(18) : `${label} confirmed.`
const guidance = (label) => (label === 'guide-changed' ? changed : first)
const neutral = ({ role, content }) => ({ role, content })

/** Compare the requested meter contract independently of process lifetime and artifact type. */
export async function guidanceWitness(dir, program, { mode, execution, artifactKind }) {
  assert.ok(['baseline', 'comparison'].includes(mode))
  assert.ok(['cold-cli', 'live-workspace'].includes(execution))
  const cold = execution === 'cold-cli'
  const historical = mode === 'baseline'
  assert.ok(cold || (artifactKind === 'source' && !historical), 'live-workspace requires the corrected source host')
  const env = await environment(
    dir,
    'chat',
    artifactKind === 'portable' ? path.join(dir, 'absent-external-runtime') : program.runtime,
  )
  const workspace = path.join(dir, 'guide-workspace')
  const wireDir = path.join(dir, 'wire')
  await Promise.all([fs.mkdir(workspace), fs.mkdir(wireDir)])
  const guide = path.join(workspace, 'AGENTS.md')
  const frames = []
  const live = new Map()
  let current
  const peer = await capturePeer(wireDir, 'chat', {
    handleTool({ protocol, body, wireSha256 }) {
      assert.equal(protocol, 'chat')
      assert.ok(current && !frames.some(({ label }) => label === current), 'unexpected provider dispatch')
      const [merged, ...tail] = body.messages.filter(({ role }) => role !== 'system' && role !== 'developer')
      assert.equal(merged.role, 'user')
      // The Chat adapter combines the leading workspace guide and first user message as two text blocks.
      assert.deepEqual(
        merged.content.map(({ type }) => type),
        ['text', 'text'],
      )
      const [preamble, opening] = merged.content.map(({ text }) => text)
      assert.ok(preamble.includes(guidance(current)), 'the real request must keep the workspace guide')
      assert.ok(preamble.includes('AGENTS.md'))
      const messages = [{ role: 'user', content: opening }, ...tail.map(neutral)]
      assert.equal(messages.at(-1).content, current)
      frames.push({
        label: current,
        history: messages.slice(0, -1),
        guide: { role: 'user', source: 'workspace', content: preamble },
        active: messages.at(-1),
        sha256: wireSha256,
      })
      return { text: answer(current) }
    },
  })
  env.IH_NEO_BASE_URL = peer.url
  async function setGuide(label) {
    if (label === steps[0] || label === 'guide-changed') await fs.writeFile(guide, guidance(label) + '\n')
  }
  async function cli(label, args) {
    const { stdout } = await exec(
      program.node,
      ['--no-experimental-sqlite', program.cli, ...args, '--session', id, '--workspace', workspace, '--json'],
      { env, cwd: workspace, windowsHide: true, timeout: 25000, maxBuffer: 1e6 },
    )
    await fs.writeFile(path.join(dir, `${label}.stdout`), stdout)
    return JSON.parse(stdout)
  }
  try {
    if (cold) {
      for (const label of steps) {
        await setGuide(label)
        current = label
        const { input } = await cli(label, [
          'ask',
          '--history-bytes',
          String(historyBytes),
          '--input-id',
          label,
          label,
        ])
        assert.equal(input.status, 'completed')
      }
    } else {
      const { localWorkspace, selectModel, withResource } = await import('@ih-neo/local-session')
      const keys = [
        'IH_CONFIG_DIR',
        'IH_NEO_PROTOCOL',
        'IH_NEO_BASE_URL',
        'IH_NEO_MODEL',
        'IH_NEO_API_KEY',
        'IH_NEO_PROMPT_CACHE',
        'NO_PROXY',
        'TEMP',
        'TMP',
        'TMPDIR',
      ]
      const restore = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
      for (const key of keys) process.env[key] = env[key]
      try {
        await withResource(
          await localWorkspace(workspace, { runtime: program.runtime, home: env.IH_NEO_HOME }),
          async (ws) => {
            const target = ws.location(id)
            const model = await selectModel(ws.load, { model: env.IH_NEO_MODEL })
            await withResource(await target.writer(false), async (log) => {
              const hosted = await target.execute(log, model, {
                historyBytes,
                onPresentation(event) {
                  if (event.type === 'model/input-meter') live.set(event.inputId, event.meter)
                },
              })
              return withResource(hosted, async ({ session, submit }) => {
                for (const label of steps) {
                  await setGuide(label)
                  current = label
                  await submit(label, label)
                  const input = await session.settled(label)
                  assert.equal(input.status, 'completed', input.code)
                }
              })
            })
          },
        )
      } finally {
        for (const key of keys) {
          if (restore[key] === undefined) delete process.env[key]
          else process.env[key] = restore[key]
        }
      }
    }
    current = undefined
    assert.deepEqual(peer.errors, [])
    assert.equal(peer.captures.length, steps.length)
    const witness = []
    for (const label of ['guide-unchanged', 'guide-changed']) {
      const i = steps.indexOf(label)
      const previous = frames[i - 1],
        next = frames[i]
      const unchanged = JSON.stringify(previous.guide) === JSON.stringify(next.guide)
      assert.equal(unchanged, label === 'guide-unchanged')
      const read = (await cli(`${label}-context`, ['context', 'show', '--input-id', label])).reading
        .inputMeter
      assert.equal(read.bodyBytes, peer.captures[i].bytes)
      const doNotCountGuide = next.history.length
      let common = 0
      while (
        common < previous.history.length &&
        common < next.history.length &&
        JSON.stringify(previous.history[common]) === JSON.stringify(next.history[common])
      )
        common++
      assert.ok(common > 0, 'the fixture must have matchable history after removing the guide')
      let observation
      if (historical) {
        assert.deepEqual(
          read.messageSections,
          {
            history: textSection([next.guide, ...next.history.slice(0, -1)]),
            current: textSection([next.history.at(-1), next.active]),
          },
          'released partition must reproduce the guide displacing the final real history message',
        )
        assert.equal(read.historyComparison, undefined)
      } else {
        assert.equal(read.sectionVersion, 2)
        assert.deepEqual(read.messageSections, {
          history: textSection(next.history),
          workspace: textSection([next.guide]),
          current: textSection([next.active]),
        })
        if (cold) {
          // No checkpoints are enabled for this fixture. Each ask has a new process and no live predecessor.
          observation = read.historyComparison
          assert.equal(observation?.kind, 'unknown')
          assert.equal(observation.scope, 'live-only')
          assert.equal(observation.reason, 'no-baseline')
          assert.equal(observation.evidence.previousDispatch, 'unknown')
          assert.deepEqual(observation.current, {
            messages: doNotCountGuide,
            jsonBytes: arrayBytes(next.history),
          })
          assert.ok(
            ['previous', 'commonMessages', 'commonBytes'].every((key) => !Object.hasOwn(observation, key)),
          )
        } else {
          observation = live.get(label)?.historyComparison
          assert.equal(observation?.kind, 'compared')
          assert.equal(observation.scope, 'live-only')
          assert.equal(observation.previous.messages, previous.history.length)
          assert.equal(observation.current.messages, next.history.length)
          assert.equal(observation.previous.jsonBytes, arrayBytes(previous.history))
          assert.equal(observation.current.jsonBytes, arrayBytes(next.history))
          assert.equal(observation.commonMessages, common)
          const identical = common === previous.history.length && common === next.history.length
          assert.equal(
            observation.commonBytes,
            arrayBytes(next.history.slice(0, common)) - Number(!identical),
          )
          assert.equal(observation.evidence.preamble, unchanged ? 'same' : 'changed')
          if (!unchanged) assert.equal(observation.localFullInputEligibility, 'blocked')
        }
      }
      witness.push({
        label,
        wireGuideUnchanged: unchanged,
        previousWireHistoryMessages: previous.history.length,
        currentHistoryMessagesWithoutGuide: doNotCountGuide,
        locallyMatchingHistoryMessages: common,
        recordedPartition: read.messageSections.history,
        recordedGuidePartition: read.messageSections.workspace,
        observation,
        wireBodyBytes: peer.captures[i].bytes,
        guideSha256: sha(next.guide.content),
        wireSha256: next.sha256,
      })
    }
    assert.equal(peer.captures.length, steps.length, 'context inspection unexpectedly dispatched a model')
    return {
      mode,
      execution,
      artifactKind,
      witness,
      providerReports: false,
    }
  } finally {
    await peer.close()
    await fs.writeFile(path.join(dir, 'guidance-wire-view.json'), json(frames))
  }
}
