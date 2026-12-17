// The worker is plain ESM so the decoder child can run without a TypeScript loader.
// Keep it next to the emitted index.js so `new URL('./worker.mjs', import.meta.url)`
// resolves in both the workspace source entry and the packed dist entry.
import { copyFile, mkdir } from 'node:fs/promises'

await mkdir(new URL('../dist/', import.meta.url), { recursive: true })
await copyFile(new URL('../src/worker.mjs', import.meta.url), new URL('../dist/worker.mjs', import.meta.url))
