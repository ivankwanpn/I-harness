import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { expect, it, vi } from 'vitest'
import { GitCommands } from '../src/GitCommands.jsx'

it('leaves Git opt-in and inserts only literal commands without submitting a line', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://git.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  const insert = vi.fn()
  const click = (node) => act(async () => node.click())
  try {
    await act(async () => root.render(<GitCommands insert={insert} />))
    const trigger = document.querySelector('button')
    await click(trigger)
    const choices = () => [...document.querySelectorAll('.neo-git-list button')]
    const names = choices().map((button) => button.querySelector('code').textContent)
    expect(names).toEqual(
      expect.arrayContaining([
        'git status -sb',
        'git diff',
        'git add -- ',
        'git commit -m ',
        'git push',
        'git switch ',
        'git worktree list',
      ]),
    )
    await act(async () => {
      choices()[0].focus()
      choices()[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.activeElement).toBe(trigger)
    expect(insert).not.toHaveBeenCalled()
    for (const [index, name] of names.entries()) {
      await click(trigger)
      await click(choices()[index])
      expect(insert).toHaveBeenLastCalledWith(name)
      expect(name).toMatch(/^git [a-z0-9 -]+$/)
      expect(choices()).toHaveLength(0)
    }
    expect(insert).toHaveBeenCalledTimes(names.length)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    vi.unstubAllGlobals()
  }
})
