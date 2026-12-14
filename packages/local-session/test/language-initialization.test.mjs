import { expect, it } from 'vitest'
import { languageInitialization } from '../src/workspace-language.mjs'
it('requests the full TypeScript project on a recognized launch and preserves operator overrides and other servers', () => {
  const name = {
    executable: process.execPath,
    args: ['/trusted/node_modules/typescript-language-server/lib/cli.mjs', '--stdio'],
  }
  expect(languageInitialization(name)).toEqual({ tsserver: { useSyntaxServer: 'never' } })
  const options = {
    preferences: { includeInlayEnumMemberValueHints: true },
    tsserver: { logVerbosity: 'off' },
  }
  expect(languageInitialization({ ...name, initializationOptions: options })).toEqual({
    ...options,
    tsserver: { ...options.tsserver, useSyntaxServer: 'never' },
  })
  const manual = { tsserver: { useSyntaxServer: 'auto' } }
  expect(languageInitialization({ ...name, initializationOptions: manual })).toBe(manual)
  expect(
    languageInitialization({ executable: '/example/rust-analyzer', initializationOptions: options }),
  ).toBe(options)
  expect(languageInitialization({ ...name, args: ['/trusted/custom/cli.mjs', '--stdio'] })).toBeUndefined()
})
