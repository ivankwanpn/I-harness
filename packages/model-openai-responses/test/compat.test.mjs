import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const require = createRequire(import.meta.url)

it("strictly assigns raw, guarded and retried Responses clients and builders to model-runtime types", () => {
  const tsc = require.resolve("typescript/lib/tsc.js")
  const fixture = join(packageRoot, "test", "types", "runtime-compat.mts")
  let output = ""
  try {
    output = execFileSync(
      process.execPath,
      [
        tsc,
        "--noEmit",
        "--strict",
        "--target",
        "ES2023",
        "--module",
        "NodeNext",
        "--allowImportingTsExtensions",
        "--types",
        "node",
        "--typeRoots",
        join(repoRoot, "node_modules", "@types"),
        fixture,
      ],
      { cwd: packageRoot, encoding: "utf8", windowsHide: true },
    )
  } catch (error) {
    output = String(error.stdout ?? "") + String(error.stderr ?? "")
    throw new Error(output)
  }
  expect(output).toBe("")
}, 30000)
