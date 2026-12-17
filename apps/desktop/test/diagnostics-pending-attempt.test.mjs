import { createRequire } from 'node:module'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { rendererDiagnosticInput } from '../src/SessionDiagnostics.jsx'

const native = process.env.IH_AUDIT_GATEWAY
const requiresGateway = it.skipIf(!native)
const sessionId = 'diagnostics-attempt'
const selection = { profile: 'diagnostic-profile', model: 'diagnostic-model' }

async function fixture() {
  const root = await mkdtemp(
    path.join(
      process.env.IH_SESSION_DIAGNOSTICS_TEST_ROOT ??
        process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ??
        tmpdir(),
      'neo-diagnostics-attempt-',
    ),
  )
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state')
  await mkdir(workspace)
  const requests = []
  const fromNative = createRequire(path.join(native, 'cli', 'package.json'))
  const runtime = {
    async load(entry) {
      if (entry === 'settings')
        return { resolveSettingsPath: () => path.join(root, 'synthetic-settings.json') }
      if (entry === 'provider-runtime/file')
        return {
          createFileProviderRuntime: () => ({
            async resolveModel() {
              return {
                status: 'ready',
                binding: {
                  providerId: selection.profile,
                  modelId: selection.model,
                  protocol: 'openai-compatible',
                  contextMetadata: {
                    identityCoverage: 'complete',
                    bindingConfigFingerprint: 'e'.repeat(64),
                  },
                  client: {
                    async *stream() {
                      requests.push(1)
                      yield { type: 'end' }
                    },
                  },
                },
              }
            },
            async directory() {
              return [{ id: selection.profile, configured: true, models: [{ id: selection.model }] }]
            },
          }),
        }
      return import(pathToFileURL(fromNative.resolve('@i-harness/' + entry)).href)
    },
  }
  const notices = []
  const host = await createDesktopHost(
    { home, runtime, workspace, session: sessionId, ...selection },
    (notice) => notices.push(notice),
  )
  const request = (method, params) => host.request(method, { sessionId, ...params })
  return {
    request,
    diagnostics: (query) => request('diagnostics/read', query),
    notices,
    requests,
    close: async () => {
      try {
        await host.close()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

requiresGateway(
  'reports the renderer bound pending attempt as matched, mismatch, or absent rather than unknown',
  async () => {
    const f = await fixture()
    try {
      await f.request('open')
      const text = 'Check the ledger.'
      await f.request('submit', { inputId: 'pending-1', text, selection })
      await vi.waitFor(
        () =>
          expect(
            f.notices.some(
              (notice) =>
                notice.type === 'committed' && notice.record.fact.type === 'turn/end',
            ),
          ).toBe(true),
        { timeout: 7000, interval: 20 },
      )
      const { birth } = await f.request('open')
      expect(birth).toMatch(/^[a-f0-9]{64}$/)
      const payload = {
        inputId: 'pending-1',
        text,
        selection,
        approval: 'scoped',
        mode: 'workspace',
        attemptBirth: birth,
      }
      const attempt = { kind: 'submit', id: 'pending-1', payload }

      const matched = rendererDiagnosticInput({ text, attempt, birth })
      expect(matched).toMatchObject({ composer: 'attempted', draft: { inputId: 'pending-1' } })
      expect(await f.diagnostics({ birth, ...matched })).toMatchObject({
        composer: 'attempted',
        draftReceipt: 'matched',
      })

      const changed = rendererDiagnosticInput({
        text: 'Changed after the attempt.',
        attempt: {
          kind: 'submit',
          id: 'pending-1',
          payload: { ...payload, text: 'Changed after the attempt.' },
        },
        birth,
      })
      expect(await f.diagnostics({ birth, ...changed })).toMatchObject({
        composer: 'attempted',
        draftReceipt: 'mismatch',
      })

      const absent = rendererDiagnosticInput({
        text: 'Never admitted.',
        attempt: {
          kind: 'submit',
          id: 'absent-1',
          payload: { ...payload, inputId: 'absent-1', text: 'Never admitted.' },
        },
        birth,
      })
      expect(await f.diagnostics({ birth, ...absent })).toMatchObject({
        composer: 'attempted',
        draftReceipt: 'no-admission-observed',
      })

      const stale = rendererDiagnosticInput({
        text,
        attempt: {
          kind: 'submit',
          id: 'pending-1',
          payload: { ...payload, attemptBirth: 'a'.repeat(64) },
        },
        birth,
      })
      expect(stale).toEqual({ composer: 'attempted' })
      expect(await f.diagnostics({ birth, ...stale })).toMatchObject({
        composer: 'attempted',
        draftReceipt: 'unknown',
      })

      // The same stale identity the retry would have sent is refused before admission.
      await expect(
        f.request('submit', { inputId: 'pending-1', text, selection, attemptBirth: 'a'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
      expect(f.requests).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  30000,
)
