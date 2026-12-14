#!/usr/bin/env node
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import spawn from 'cross-spawn'

const locations = {
  IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT: 'evidence',
  IH_LONG_GROWTH_EVIDENCE_DIR: 'history',
  IH_CONFIG_DIR: 'settings',
}
export const EVIDENCE_DIRECTORY_VARS = Object.freeze(Object.keys(locations))

/** Prepare the directories used by Neo's integration tests. Explicit evidence and settings paths win. */
export function testEnvironment(source = process.env, base) {
  const env = { ...source }
  const systemTemp =
    process.platform === 'win32' ? realpathSync.native(source.TEMP || source.TMP || tmpdir()) : tmpdir()
  const missing = EVIDENCE_DIRECTORY_VARS.filter((key) => !source[key])
  let scratch = systemTemp
  if (base || missing.length || source.IH_NEO_TEST_ROOT) {
    const parent = path.resolve(source.IH_NEO_TEST_ROOT || systemTemp)
    if (!base) mkdirSync(parent, { recursive: true })
    const run = base ?? mkdtempSync(path.join(parent, 'ih-neo-test-'))
    for (const key of missing) {
      const selected = path.join(run, locations[key])
      mkdirSync(selected, { recursive: true })
      env[key] = selected
    }
    if (source.IH_NEO_TEST_ROOT) {
      scratch = path.join(run, 'tmp')
      mkdirSync(scratch, { recursive: true })
      scratch = realpathSync.native(scratch)
    }
  }
  if (process.platform === 'win32' || source.IH_NEO_TEST_ROOT) {
    for (const key of Object.keys(env)) {
      if (['TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())) delete env[key]
    }
    Object.assign(env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch })
  }
  return env
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [command, ...args] = process.argv.slice(2)
  if (command) {
    const child = spawn.sync(command, args, { env: testEnvironment(), stdio: 'inherit', windowsHide: true })
    if (child.error) console.error(child.error.message)
    process.exitCode = child.status ?? 1
  } else {
    console.error('Usage: node scripts/test-env.mjs <command> [arguments]')
    process.exitCode = 1
  }
}
