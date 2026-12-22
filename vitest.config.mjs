import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The root test script runs these two suites with node:test first.
    exclude: [
      ...configDefaults.exclude,
      'baseline/**',
      'packages/ptc-protocol/test/*.test.mjs',
      'packages/test-support/test/*.test.mjs',
    ],
  },
})
