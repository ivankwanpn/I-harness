import { expect, it } from 'vitest'
import { terminalFollower } from '../src/terminal-follower.mjs'

it('acknowledges the painted screen and ordered data before publishing the terminal exit', () => {
  const events = [],
    f = terminalFollower({ watch: 'one' }, (e) => events.push(e))
  f.begin(4)
  f.data(4, 7, 'abc')
  f.acknowledge(9)
  expect(events).toEqual([])
  f.acknowledge(4)
  f.data(7, 9, 'de')
  f.data(9, 11, 'fg')
  f.finish({ type: 'terminal/exit', end: 11, exitCode: 0 })
  expect(events.map((e) => e.data)).toEqual(['abc'])
  f.acknowledge(4)
  expect(events).toHaveLength(1)
  f.acknowledge(7)
  expect(events[1]).toMatchObject({ from: 7, end: 11, data: 'defg' })
  f.acknowledge(11)
  expect(events[2]).toMatchObject({ type: 'terminal/exit', end: 11 })
  f.acknowledge(11)
  expect(events).toHaveLength(3)
})

it('counts UTF-8 bytes and invalidates only the slow display generation once', () => {
  const events = [],
    f = terminalFollower({ watch: 'slow' }, (e) => events.push(e))
  f.begin(0)
  f.acknowledge(0)
  f.data(0, 1, 'a')
  f.data(1, 800001, '界'.repeat(800000))
  f.data(800001, 800002, 'b')
  f.acknowledge(1)
  f.finish({ type: 'terminal/exit', end: 800002, exitCode: 0 })
  expect(events.map((e) => e.type)).toEqual(['terminal/data', 'terminal/resync'])
  expect(f.active).toBe(false)
})
