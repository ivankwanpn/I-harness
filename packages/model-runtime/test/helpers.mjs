import { createHash } from "node:crypto"
import * as fsp from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"
import { CredentialRefError, CredentialShadowedError } from "@ih-neo/credential-refs"

export async function scratch(prefix = "neo-model-runtime-") {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), prefix))
  onTestFinished(() => dir.remove())
  return dir.path
}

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

export function fakeClientFactory({ events = [], withPrepare = true } = {}) {
  const built = []
  const preparedCalls = []
  const streamCalls = []
  function buildClient(profile, model) {
    const entry = { profile, model, client: undefined, builds: built.length + 1 }
    const client = {
      get executionIdentity() {
        return profile.executionIdentity
      },
      stream(request) {
        streamCalls.push({ entry, request })
        return (async function* () {
          yield* events
        })()
      },
    }
    if (withPrepare) {
      client.prepare = async (request) => {
        const prepared = {
          marker: "fake-prepared",
          clientEntry: entry,
          measurement: {
            input: {
              version: 1,
              protocol: profile.protocol,
              modelId: model,
              expectedModelId: model,
              coverage: "complete",
              uncertainties: [],
              overriddenInputFields: [],
              components: {},
            },
            output: { capSupport: "unknown", minimumCap: 1, source: "request" },
            packet: { sizeKind: "http-json-body", bodyBytes: 2, signatureBytes: 0 },
          },
          validation: {
            version: 1,
            route: profile.protocol,
            status: "partial",
            coverage: "final-protocol",
            native: "absent",
            issues: [],
            gaps: ["limit-unverified"],
            omittedIssueCount: 0,
          },
          async *stream() {
            yield { type: "text/chunk", text: "fake-ok" }
            yield { type: "end" }
          },
          withOutputCap(cap) {
            return { ...prepared, cap }
          },
        }
        preparedCalls.push({ entry, request, prepared })
        return prepared
      }
    }
    entry.client = client
    built.push(entry)
    return client
  }
  return { buildClient, built, preparedCalls, streamCalls }
}

export function memoryConfigStore(initialLlm = { providers: {}, defaultModel: { provider: "", model: "" } }) {
  let llm = structuredClone({
    providers: initialLlm.providers ?? {},
    defaultModel: initialLlm.defaultModel ?? { provider: "", model: "" },
    ...(initialLlm.videoAudio ? { videoAudio: initialLlm.videoAudio } : {}),
  })
  let revision = 0
  let stamp = { kind: "present", sha256: createHash("sha256").update(JSON.stringify(llm)).digest("hex") }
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
      throw Object.assign(new Error("settings section conflict"), {
        name: "ProviderConfigConflictError",
        code: "settings-section-conflict",
        expected: options.expectedRevision,
        actual: revision,
      })
    }
    if (options.expectedStamp && JSON.stringify(options.expectedStamp) !== JSON.stringify(stamp)) {
      throw Object.assign(new Error("settings section conflict"), {
        name: "ProviderConfigConflictError",
        code: "settings-section-conflict",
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
        provider: input.defaultModel?.provider ?? "",
        model: input.defaultModel?.model ?? "",
        ...(input.defaultModel?.reasoningEffort !== undefined
          ? { reasoningEffort: input.defaultModel.reasoningEffort }
          : {}),
      },
      ...(input.videoAudio !== undefined ? { videoAudio: structuredClone(input.videoAudio) } : {}),
    }
    stamp = { kind: "present", sha256: createHash("sha256").update(JSON.stringify(llm)).digest("hex") }
    return snapshot()
  }
  const store = {
    readCount: 0,
    async readObserved() {
      store.readCount += 1
      return { kind: "loaded", snapshot: snapshot(), stamp }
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

export function memoryCredentials(initialRefs = {}, env = {}) {
  const refs = { ...initialRefs }
  function envValue(ref) {
    const value = env[ref]
    return typeof value === "string" && value.trim() !== "" ? value : undefined
  }
  function validateRef(ref) {
    if (typeof ref !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
      throw new CredentialRefError("invalid credential ref")
    }
  }
  return {
    refs,
    describe(names) {
      const out = {}
      for (const ref of names) {
        validateRef(ref)
        out[ref] = envValue(ref) !== undefined
          ? { configured: true, source: "env", writable: false }
          : Object.hasOwn(refs, ref)
            ? { configured: true, source: "file", writable: true }
            : { configured: false, source: "file", writable: true }
      }
      return out
    },
    async set(ref, value) {
      validateRef(ref)
      if (typeof value !== "string" || value.trim() === "") {
        throw new CredentialRefError("invalid credential value")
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

export async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"))
}

export async function writeJson(file, value) {
  await fsp.writeFile(file, JSON.stringify(value, null, 2))
}
