import { join } from "node:path"

// These tests exercise process ownership and saved output through the
// selected Agent Shell. PowerShell-specific tests own its discovery and argv.
export function backgroundJobShell() {
  return process.platform === "win32"
    ? { id: "cmd", label: "Command Prompt", command: process.env.ComSpec ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), dialect: "cmd" as const }
    : { id: "bash", label: "Bash", command: "bash", dialect: "posix" as const }
}

export function nodeJobCommand(script: string, ...args: string[]): string {
  const quote = process.platform === "win32"
    ? (value: string) => `"${value}"`
    : (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return [process.execPath, script, ...args].map(quote).join(" ")
}
