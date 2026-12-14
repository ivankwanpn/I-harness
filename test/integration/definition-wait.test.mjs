import fs from 'node:fs/promises'
import path from 'node:path'
import { it, expect } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
const runtime = process.env.IH_AUDIT_GATEWAY

it.skipIf(!runtime)(
  'keeps definition waits local to the workspace without changing launch settings or unrelated sessions',
  async () => {
    const cases = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'definition-wait-'),
    )
    const home = path.join(cases, 'state'),
      alpha = path.join(cases, 'alpha'),
      beta = path.join(cases, 'beta')
    await Promise.all([fs.mkdir(alpha), fs.mkdir(beta)])
    const open = (root) => localWorkspace(root, { home, runtime })
    const profile = {
      id: 'local-lang',
      label: 'Local',
      kind: 'lsp',
      languageId: 'typescript',
      executable: process.execPath,
      args: [],
    }
    await withResource(await open(alpha), async (a) => {
      const first = await a.services.profiles.edit({ revision: 0, profile })
      const wait = a.services.definitionWait
      expect(await wait.read()).toEqual({ revision: 0, timeoutMs: null })
      expect(await wait.set({ revision: 0, timeoutMs: null })).toEqual({ revision: 0, timeoutMs: null })
      for (const value of [0, -1, 1.5, NaN, Infinity, 2147483648, '5', undefined])
        await expect(wait.set({ revision: 0, timeoutMs: value })).rejects.toMatchObject({
          code: 'DEFINITION_TIMEOUT_INVALID',
        })
      await withResource(await open(alpha), async (second) => {
        const prior = await second.services.definitionWait.read()
        expect(await wait.set({ revision: 0, timeoutMs: 350 })).toEqual({ revision: 1, timeoutMs: 350 })
        await expect(second.services.definitionWait.set({ ...prior, timeoutMs: 700 })).rejects.toMatchObject({
          code: 'DEFINITION_WAIT_CHANGED',
        })
        expect(await second.services.definitionWait.read()).toEqual({ revision: 1, timeoutMs: 350 })
      })
      expect(await a.services.profiles.read()).toEqual(first)
      await withResource(await open(beta), async (other) => {
        expect(await other.services.definitionWait.read()).toEqual({ revision: 0, timeoutMs: null })
      })
    })
    await withResource(await open(alpha), async (a) => {
      expect(await a.services.definitionWait.read()).toEqual({ revision: 1, timeoutMs: 350 })
      expect(await a.services.definitionWait.set({ revision: 1, timeoutMs: null })).toEqual({
        revision: 2,
        timeoutMs: null,
      })
      expect(await a.services.profiles.read()).toEqual({ revision: 1, profiles: [profile] })
    })
  },
)
