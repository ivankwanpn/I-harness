import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { displayCommand } from '../src/LocalCommands.jsx'

describe('warm-glass desktop theme & command readability', () => {
  it('strips repetitive PowerShell wrapper prologues while keeping plain commands untouched', () => {
    expect(
      displayCommand("$ErrorActionPreference='Stop';$env:GIT_TERMINAL_PROMPT='0'; git verify-tag v0.2.2"),
    ).toBe('git verify-tag v0.2.2')
    expect(
      displayCommand('$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"; npm test'),
    ).toBe('npm test')
    expect(displayCommand('git status -s')).toBe('git status -s')
    expect(displayCommand("$ErrorActionPreference='Stop';")).toBe("$ErrorActionPreference='Stop';")
    expect(displayCommand('')).toBe('')
  })

  it('defines warm obsidian dark and warm linen light tokens with reduced-motion guardrails', () => {
    const tokens = readFileSync(new URL('../src/desktop-appearance.css', import.meta.url), 'utf8')
    const theme = readFileSync(new URL('../src/warm-glass-theme.css', import.meta.url), 'utf8')

    expect(tokens).toContain('--ih-accent: #de7e5d;')
    expect(tokens).toContain('--ih-accent: #c96442;')
    expect(tokens).toContain('--ih-glass-blur:')
    expect(tokens).toContain('--ih-specular:')
    expect(theme).toContain('backdrop-filter:')
    expect(theme).toContain('@media (prefers-reduced-motion: reduce)')
    expect(theme).toContain('.composer-approval-trigger[data-full-access-pending]')
    expect(theme).toContain('.neo-progress-stack')
    expect(theme).toContain('.neo-team-float')
  })
})
