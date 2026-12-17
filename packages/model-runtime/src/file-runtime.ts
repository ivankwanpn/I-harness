import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { createCodexSubscription } from "@ih-neo/codex-subscription"
import { createCredentialStore } from "@ih-neo/credential-refs"
import { acquireSessionLock, type SessionLock } from "@ih-neo/fs-lock"
import {
  createProviderConfig,
  type ProviderConfigObservation,
  type ProviderConfigMutationOptions,
  type ProviderConfigSnapshot,
} from "@ih-neo/provider-config"
import { createModelRuntime } from "./runtime.ts"
import type {
  CodexSubscriptionAdapter,
  FileModelRuntimeOptions,
  ModelConfigStore,
  ModelDescriptor,
  ModelRuntime,
  ResolveModelInput,
} from "./types.ts"
import {
  normalizeModelRetryLimit,
  normalizeModelWait,
} from "./validation.ts"

const COMMENT_LINE = /^\s*(\/\/|#|\/\*|\*|\*\/)/
const BLOCK_START = /^\s*\/\*/
const BLOCK_END = /\*\//

/** Strip full-line comments/blank lines exactly like provider-config's reader. */
function stripCommentLines(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n")
  const structural: string[] = []
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (inBlock) {
      if (BLOCK_END.test(trimmed)) inBlock = false
      continue
    }
    if (BLOCK_START.test(trimmed)) {
      if (!BLOCK_END.test(trimmed.slice(trimmed.indexOf("/*") + 2))) inBlock = true
      continue
    }
    if (COMMENT_LINE.test(trimmed) || trimmed === "") continue
    structural.push(line)
  }
  return structural.join("\n")
}

async function readRawSettings(settingsPath: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readFile(settingsPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new Error("Cannot read provider configuration document")
  }
  let value: unknown
  try {
    value = JSON.parse(stripCommentLines(raw))
  } catch {
    throw new Error("Invalid provider configuration document")
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid provider configuration document")
  }
  return value as Record<string, unknown>
}

function fixedConfigStore(observation: ProviderConfigObservation): ModelConfigStore {
  return {
    async readObserved() {
      return observation
    },
    async setLlm(
      _input: unknown,
      _options?: ProviderConfigMutationOptions,
    ): Promise<ProviderConfigSnapshot> {
      throw new Error("Probe runtime configuration is read-only")
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * File-backed host adapter. Reads settings.json through Neo provider-config
 * (strict observed reads, atomic CAS writes, unknown fields and comments kept),
 * credentials through Neo credential-refs, Codex accounts through Neo
 * codex-subscription, and serializes calls with Neo fs-lock `.provider.lock`
 * leases. Model calls themselves never hold a file lease.
 */
export function createFileModelRuntime(options: FileModelRuntimeOptions): ModelRuntime {
  const settingsPath = resolve(options.settingsPath)
  const credentialsPath = resolve(options.credentialsPath)
  const store = createProviderConfig({ path: settingsPath })
  const credentials = createCredentialStore(credentialsPath, options.credentialOptions)
  const ownsCodex = options.codex === undefined
  const codex: CodexSubscriptionAdapter =
    options.codex ??
    createCodexSubscription({
      directory: join(dirname(credentialsPath), "coding-plans", "openai-codex"),
      ...(options.codexOptions ?? {}),
    })
  const readModelWait = async () =>
    normalizeModelWait((await readRawSettings(settingsPath)).modelWait)
  const readModelRetryLimit = async () =>
    normalizeModelRetryLimit((await readRawSettings(settingsPath)).modelRetryLimit)
  const runtime = createModelRuntime({
    configStore: store,
    credentials,
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    registry: options.registry,
    ...(options.buildClient !== undefined ? { buildClient: options.buildClient } : {}),
    codex,
    readModelWait,
    readModelRetryLimit,
  })
  const lockPaths = [
    ...new Set(
      [settingsPath, credentialsPath].map((path) =>
        process.platform === "win32" ? path.toLowerCase() : path,
      ),
    ),
  ].sort()
  let tail: Promise<unknown> = Promise.resolve()

  async function acquireAll(): Promise<SessionLock[]> {
    const locks: SessionLock[] = []
    try {
      for (const path of lockPaths) {
        locks.push(
          await acquireSessionLock({ lockPath: `${path}.provider.lock`, deadlineMs: 10000 }),
        )
      }
      return locks
    } catch (error) {
      for (const lock of locks.reverse()) {
        try {
          await lock.release()
        } catch {
          /* Preserve the acquisition failure. */
        }
      }
      throw error
    }
  }

  async function releaseAll(locks: SessionLock[]): Promise<void> {
    for (const lock of locks.reverse()) await lock.release()
  }

  const result: Record<string, unknown> = {}
  for (const key of Object.keys(runtime) as (keyof ModelRuntime)[]) {
    if (key === "describeModelBindingMetadata") {
      result[key] = (input: ResolveModelInput) =>
        runtime.describeModelBindingMetadata(input)
      continue
    }
    if (key === "probeModels") {
      result[key] = (id: string, probeOptions?: Parameters<ModelRuntime["probeModels"]>[1]) => {
        const job = tail.then(async () => {
          const locks = await acquireAll()
          try {
            const observed = await store.readObserved()
            const probeRuntime = createModelRuntime({
              configStore: fixedConfigStore(observed),
              credentials: createCredentialStore(
                credentialsPath,
                options.credentialOptions,
              ),
              ...(options.auth !== undefined ? { auth: options.auth } : {}),
              registry: options.registry,
              ...(options.buildClient !== undefined
                ? { buildClient: options.buildClient }
                : {}),
              codex,
            })
            return {
              invoke: () =>
                probeRuntime.probeModels(
                  id,
                  probeOptions,
                ) as Promise<ModelDescriptor[]>,
            }
          } finally {
            await releaseAll(locks)
          }
        })
        tail = job.then(
          () => undefined,
          () => undefined,
        )
        return job.then((work) => work.invoke())
      }
      continue
    }
    const method = (
      runtime[key] as (...args: unknown[]) => Promise<unknown>
    ).bind(runtime)
    result[key] = (...args: unknown[]) => {
      const job = tail.then(async () => {
        const locks = await acquireAll()
        try {
          return { value: await method(...args) }
        } finally {
          await releaseAll(locks)
        }
      })
      tail = job.then(
        () => undefined,
        () => undefined,
      )
      return job.then((work) => work.value)
    }
  }
  let closePromise: Promise<void> | undefined
  result.close = () =>
    (closePromise ??= (async () => {
      await tail
      if (ownsCodex) await codex.close?.()
    })())
  return result as unknown as ModelRuntime
}
