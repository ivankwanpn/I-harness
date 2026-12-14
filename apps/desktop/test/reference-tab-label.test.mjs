import { expect, it } from 'vitest'
import { referenceTabLabel } from '../src/reference-tab-label.mjs'
it('labels only open reference tabs and distinguishes two analyses of the same config', () => {
  const jobs = [
    { id: 'aaaaaa01', kind: 'find_references', referenceConfig: 'packages/rates/tsconfig.json' },
    { id: 'bbbbbb02', kind: 'find_references', referenceConfig: 'packages/order/tsconfig.json' },
    { id: 'cccccc03', kind: 'find_references', referenceConfig: 'packages/rates/tsconfig.json' },
    { id: 'else', kind: 'verify_tests' },
  ]
  const tabs = jobs.map((j) => 'job:' + j.id)
  expect(referenceTabLabel(tabs[0], [tabs[0]], jobs)).toBe('符號引用')
  expect(referenceTabLabel(tabs[0], tabs.slice(0, 2), jobs)).toBe('引用 · rates')
  expect(referenceTabLabel(tabs[0], tabs, jobs)).not.toBe(referenceTabLabel(tabs[2], tabs, jobs))
  expect(referenceTabLabel(tabs[3], tabs, jobs)).toBeUndefined()
})
