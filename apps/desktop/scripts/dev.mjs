import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildDesktop } from './build.mjs'
await buildDesktop()
const electron = process.env.IH_NEO_ELECTRON || createRequire(import.meta.url)('electron')
const shell = fileURLToPath(new URL('../src/main.cjs', import.meta.url))
const env = { ...process.env, IH_NEO_NODE: process.execPath }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [shell, ...process.argv.slice(2)], {
  env,
  stdio: 'inherit',
  windowsHide: false,
})
child.once('error', (error) => {
  console.error(error.message)
  process.exitCode = 1
})
child.once('close', (code) => {
  process.exitCode = code ?? 1
})
