import { createHash } from "node:crypto"
import * as fsp from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"

export async function scratch(prefix = "neo-provider-config-") {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), prefix))
  onTestFinished(() => dir.remove())
  return dir.path
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

export async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"))
}

export async function writeJson(file, value) {
  await fsp.writeFile(file, JSON.stringify(value, null, 2))
}
