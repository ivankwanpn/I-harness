import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ContextIndicator } from '../src/ContextIndicator.jsx'

let root, editor, button, svg, click
const tip = () => document.querySelector('[role=tooltip]')
const pointer = (type, target, relatedTarget, pointerType = 'mouse') => act(async () => {
  target.dispatchEvent(new window.PointerEvent(type, { pointerType, relatedTarget, bubbles: true }))
})

beforeEach(async () => {
  const { window } = new JSDOM('<main></main>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('innerWidth', 660)
  vi.stubGlobal('innerHeight', 470)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  click = vi.fn()
  const view = { lastReading: { input: 25, capacity: 100, quality: 'reported' } }
  await act(async () => root.render(<><textarea /><ContextIndicator view={view} click={click} /></>))
  editor = document.querySelector('textarea')
  button = document.querySelector('.neo-context-indicator')
  svg = button.querySelector('svg')
})

afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

it('opens on the first pointerover from a mounted React editor even if its pointerout was lost', async () => {
  await pointer('pointerover', svg, editor)
  expect(tip()).not.toBeNull()
  expect(tip().textContent).toContain('25%')
  expect(button.getAttribute('aria-describedby')).toBe(tip().id)
  await pointer('pointerout', svg, editor)
  expect(tip()).toBeNull()
  expect(button.hasAttribute('aria-describedby')).toBe(false)
})

it.each(['Escape', 'click'])('keeps the tip dismissed after %s until the pointer re-enters', async action => {
  await pointer('pointerover', svg, null)
  expect(tip()).not.toBeNull()
  await act(async () => {
    if (action === 'click') button.click()
    else document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  expect(click).toHaveBeenCalledTimes(action === 'click' ? 1 : 0)
  expect(tip()).toBeNull()
  const circle = svg.querySelector('circle')
  await pointer('pointerout', svg, circle)
  await pointer('pointerover', circle, svg)
  await pointer('pointermove', circle, null)
  expect(tip()).toBeNull()
  await pointer('pointerout', circle, editor)
  await pointer('pointerout', editor, svg)
  await pointer('pointerover', svg, editor)
  expect(tip()).not.toBeNull()
})

it('ignores touch while allowing keyboard focus independently of hover', async () => {
  await pointer('pointerover', svg, null, 'touch')
  expect(tip()).toBeNull()
  await act(async () => button.focus())
  expect(tip()).not.toBeNull()
  await pointer('pointerover', svg, null)
  await pointer('pointerout', svg, editor)
  expect(tip()).not.toBeNull()
  await act(async () => button.blur())
  expect(tip()).toBeNull()
})
