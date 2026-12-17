// The PowerShell worker is plain script so the spawned process never needs a TypeScript loader.
// Copy it next to the emitted port.js so `new URL('./worker.ps1', import.meta.url)` resolves
// from both the workspace source entry and the packed dist entry.
import { copyFile, mkdir } from 'node:fs/promises'

await mkdir(new URL('../dist/', import.meta.url), { recursive: true })
await copyFile(new URL('../src/worker.ps1', import.meta.url), new URL('../dist/worker.ps1', import.meta.url))
