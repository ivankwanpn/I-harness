import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { localWorkspace, localFailure, withResource } from '@ih-neo/local-session'
import { parseAgentPreset } from '@ih-neo/agent-preset'

export const presetHelp = `ih-neo preset --session NEW_ID --file PRESET.json [--workspace DIR] [--confirm DIGEST]
Preview a named preset, then create a new conversation with the confirmed read tools. No model call.`
export async function runPreset(args) {
  let v, raw
  if (args.includes('--help')) return console.log(presetHelp)
  const str = { type: 'string' }
  try {
    v = parseArgs({
      args,
      options: { workspace: str, session: str, file: str, confirm: str, json: { type: 'boolean' } },
    }).values
    if (!v.session?.trim() || !v.file?.trim() || (v.workspace !== undefined && !v.workspace.trim()))
      throw Error()
    raw = parseAgentPreset(await readFile(v.file, 'utf8'))
  } catch {
    throw localFailure('INVALID_PRESET', 'Invalid preset or arguments. ' + presetHelp)
  }
  const data = await withResource(await localWorkspace(v.workspace ?? process.cwd()), (ws) =>
    v.confirm === undefined
      ? ws.presets.prepare(v.session, raw)
      : ws.presets.create(v.session, raw, v.confirm),
  )
  console.log(JSON.stringify(data))
}
