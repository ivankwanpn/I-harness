// Test-only fixtures owned by local-session.
//
// Model adapters and model-runtime keep their own private test helpers. Tests in
// local-session must not reach into another package's private test/ directory,
// so the minimal fixtures used by local-session's integration tests live here.
//
// Attribution: the SSE encoders are copied from
// packages/model-openai-responses/test/support.mjs (openAiResponsesSse) and
// packages/model-anthropic/test/support.mjs (anthropicMessagesSse).
// emptyRegistry, memoryConfigStore and memoryCredentials are copied from
// packages/model-runtime/test/helpers.mjs. Keep these wire shapes in sync when
// the protocol fixtures change.
import { createHash } from 'node:crypto'
import { CredentialRefError, CredentialShadowedError } from '@ih-neo/credential-refs'

/** Encode fixture frames as an OpenAI Responses SSE body. */
export function openAiResponsesSse(frames) {
  return frames
    .map((frame) =>
      typeof frame === 'string' ? frame : `data: ${JSON.stringify(frame)}\n\n`,
    )
    .join('')
}

/** Encode fixture frames as an Anthropic Messages SSE body. */
export function anthropicMessagesSse(frames) {
  return frames
    .map((frame) =>
      typeof frame === 'string'
        ? frame
        : `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
    )
    .join('')
}

/** In-memory model registry fixture (same shape as model-runtime's test helper). */
export function emptyRegistry(overrides = {}) {
  const profiles = new Map((overrides.profiles ?? []).map((profile) => [profile.name, profile]))
  const registry = {
    list: () => [...profiles.values()],
    get: (name) => profiles.get(name),
    ...(overrides.probeModels ? { probeModels: overrides.probeModels } : {}),
    ...(overrides.buildClient ? { buildClient: overrides.buildClient } : {}),
  }
  return registry
}

/** Revisioned in-memory provider-config store fixture. */
export function memoryConfigStore(initialLlm = { providers: {}, defaultModel: { provider: '', model: '' } }) {
  let llm = structuredClone({
    providers: initialLlm.providers ?? {},
    defaultModel: initialLlm.defaultModel ?? { provider: '', model: '' },
    ...(initialLlm.videoAudio ? { videoAudio: initialLlm.videoAudio } : {}),
  })
  let revision = 0
  let stamp = { kind: 'present', sha256: createHash('sha256').update(JSON.stringify(llm)).digest('hex') }
  function snapshot() {
    return {
      llm: structuredClone(llm),
      canonicalLlm: structuredClone(llm),
      revision,
      stamp,
    }
  }
  function check(options = {}) {
    if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
      throw Object.assign(new Error('settings section conflict'), {
        name: 'ProviderConfigConflictError',
        code: 'settings-section-conflict',
        expected: options.expectedRevision,
        actual: revision,
      })
    }
    if (options.expectedStamp && JSON.stringify(options.expectedStamp) !== JSON.stringify(stamp)) {
      throw Object.assign(new Error('settings section conflict'), {
        name: 'ProviderConfigConflictError',
        code: 'settings-section-conflict',
        expected: options.expectedRevision ?? revision,
        actual: revision,
      })
    }
  }
  function next(input) {
    revision += 1
    llm = {
      providers: structuredClone(input.providers ?? {}),
      defaultModel: {
        provider: input.defaultModel?.provider ?? '',
        model: input.defaultModel?.model ?? '',
        ...(input.defaultModel?.reasoningEffort !== undefined
          ? { reasoningEffort: input.defaultModel.reasoningEffort }
          : {}),
      },
      ...(input.videoAudio !== undefined ? { videoAudio: structuredClone(input.videoAudio) } : {}),
    }
    stamp = { kind: 'present', sha256: createHash('sha256').update(JSON.stringify(llm)).digest('hex') }
    return snapshot()
  }
  const store = {
    readCount: 0,
    async readObserved() {
      store.readCount += 1
      return { kind: 'loaded', snapshot: snapshot(), stamp }
    },
    async setLlm(input, options) {
      check(options)
      return next(input)
    },
    async dropLegacyTuiProvider(_id, options) {
      check(options)
      return snapshot()
    },
  }
  return store
}

/** In-memory credential store fixture with the public credential-ref errors. */
export function memoryCredentials(initialRefs = {}, env = {}) {
  const refs = { ...initialRefs }
  function envValue(ref) {
    const value = env[ref]
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  }
  function validateRef(ref) {
    if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
      throw new CredentialRefError('invalid credential ref')
    }
  }
  return {
    refs,
    describe(names) {
      const out = {}
      for (const ref of names) {
        validateRef(ref)
        out[ref] = envValue(ref) !== undefined
          ? { configured: true, source: 'env', writable: false }
          : Object.hasOwn(refs, ref)
            ? { configured: true, source: 'file', writable: true }
            : { configured: false, source: 'file', writable: true }
      }
      return out
    },
    async set(ref, value) {
      validateRef(ref)
      if (typeof value !== 'string' || value.trim() === '') {
        throw new CredentialRefError('invalid credential value')
      }
      if (envValue(ref) !== undefined) {
        throw new CredentialShadowedError(`credential ref ${ref} is provided by the environment variable ${ref}; a file write would never take effect`)
      }
      refs[ref] = value
    },
    async unset(ref) {
      validateRef(ref)
      if (envValue(ref) !== undefined) {
        throw new CredentialShadowedError(`credential ref ${ref} is provided by the environment variable ${ref}; a file write would never take effect`)
      }
      delete refs[ref]
    },
    resolve(ref) {
      validateRef(ref)
      return envValue(ref) ?? refs[ref]
    },
  }
}
