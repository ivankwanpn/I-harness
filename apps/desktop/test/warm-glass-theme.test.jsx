import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { displayCommand } from '../src/LocalCommands.jsx'

describe('warm-glass desktop theme & command readability', () => {
  it('strips repetitive PowerShell setup prologues without oversimplifying real commands', () => {
    expect(
      displayCommand("$ErrorActionPreference='Stop';$env:GIT_TERMINAL_PROMPT='0'; git verify-tag v0.2.2"),
    ).toBe('git verify-tag v0.2.2')
    expect(
      displayCommand(
        "Set-Location -LiteralPath './I-harness';$env:GIT_TERMINAL_PROMPT='0'; npm run test -- LoginCard",
      ),
    ).toBe('npm run test -- LoginCard')
    expect(
      displayCommand('$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"; pnpm test'),
    ).toBe('pnpm test')
    expect(
      displayCommand(
        "$ErrorActionPreference='Stop'\nSet-Location -LiteralPath './I-harness'\n[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\ngit log -n 5",
      ),
    ).toBe('git log -n 5')
    // Standalone commands, pure setup statements, or paths containing semicolons inside quotes stay intact
    expect(displayCommand("Set-Location -LiteralPath './I-harness'")).toBe(
      "Set-Location -LiteralPath './I-harness'",
    )
    expect(displayCommand("Set-Location -LiteralPath './I-harness';$env:FOO='1'")).toBe(
      "Set-Location -LiteralPath './I-harness';$env:FOO='1'",
    )
    expect(displayCommand('echo "a;b" && git status')).toBe('echo "a;b" && git status')
    expect(displayCommand('git status -s')).toBe('git status -s')
    expect(displayCommand("$ErrorActionPreference='Stop';")).toBe("$ErrorActionPreference='Stop';")
    expect(displayCommand('')).toBe('')
  })

  it('defines WCAG-contrast warm obsidian/linen tokens, centered Ctrl+K animation, and strict reduced-motion', () => {
    const tokens = readFileSync(new URL('../src/desktop-appearance.css', import.meta.url), 'utf8')
    const theme = readFileSync(new URL('../src/warm-glass-theme.css', import.meta.url), 'utf8')
    const accessDialog = readFileSync(new URL('../src/access-dialog.html', import.meta.url), 'utf8')

    // High-contrast ink on dark warm terracotta (#e58867 + #191410) and light burnt terracotta (#b8512e + #ffffff)
    expect(tokens).toContain('--ih-accent: #e58867;')
    expect(tokens).toContain('--ih-primary-ink: #191410;')
    expect(tokens).toContain('--ih-accent: #b8512e;')
    expect(tokens).toContain('--ih-primary-ink: #ffffff;')

    // Floating glass islands + centered Quick Open animation preserving translateX(-50%)
    expect(theme).toContain('.neo-nav-surface:not(.neo-nav-overlay)')
    expect(theme).toContain('@keyframes ih-quick-in')
    expect(theme).toContain('transform: translateX(-50%)')
    expect(theme).toContain('.composer-approval-trigger[data-full-access-pending]')
    expect(theme).toContain('.neo-workbench.neo-linked-chat')

    // Reduced-motion strictly neutralizes active button press transform
    expect(tokens).toContain('.neo-workbench button:active:not(:disabled)')
    expect(theme).toContain('.neo-workbench button:active:not(:disabled)')
    expect(theme).toContain('transform: none !important;')
    expect(accessDialog).toContain('footer button:active')
  })
})
