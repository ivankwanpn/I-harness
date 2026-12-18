import { createHash } from 'node:crypto'
import { parseAgentPreset, previewAgentPreset, selectAgentPreset } from '@ih-neo/agent-preset'
import { modelDirectory, hasDirectModelRoute } from './model.mjs'
import { localFailure, withResource } from './resource.mjs'

// Presets are saved once at conversation creation. Only these host-owned builtins
// participate. A file cannot enable a bundle, a writer, an account or an executable.
const names = new Map([
  ['files', ['read_file']],
  ['search', ['find_files', 'search_text']],
  ['workspace-context', ['read_session_goal', 'read_project_notes', 'read_saved_output']],
  ['project-skills', ['project_skills']],
  ['todos', ['read_todos']],
])
export function sessionPresets({ location, extensions, load, sessionScope }) {
  async function catalog(model) {
    const enabled = new Set((await extensions.read()).snapshot.bundleIds)
    const allowedTools = [...names].flatMap(([key, list]) =>
      extensions.known.has(key) && !enabled.has(key) ? [] : list,
    )
    const direct =
      model?.profile === null && hasDirectModelRoute() && model.model === process.env.IH_NEO_MODEL
    const models = model
      ? (await modelDirectory(load, direct ? { profile: null, model: model.model } : undefined)).choices
      : []
    return { allowedTools, models }
  }
  async function prepare(id, raw) {
    const preset = parseAgentPreset(raw)
    const preview = previewAgentPreset(preset, await catalog(preset.model))
    const digest = createHash('sha256')
      .update(JSON.stringify(['preset/v1', sessionScope, id, preview]))
      .digest('hex')
    return { preview, digest }
  }
  return {
    prepare,
    async create(id, raw, confirmed) {
      const { preview, digest } = await prepare(id, raw)
      if (confirmed !== digest) throw localFailure('PRESET_CHANGED', '設定或工具清單已變更，請再次預覽。')
      const preset = selectAgentPreset(preview, await catalog(preview.preset.model))
      const loc = location(id, { preset })
      const prev = await loc.read(true)
      if (prev)
        return withResource(prev, () => {
          throw localFailure('PRESET_SESSION_EXISTS', '請指定新的會話名稱。')
        })
      return withResource(await loc.writer(false), (log) => ({
        sessionId: id,
        birth: log.records()[0].digest,
        preset,
      }))
    },
  }
}

export function presetTools(preset, tools) {
  if (!preset) return tools
  const permitted = new Set([...names.values()].flat())
  const selected = new Set(preset.tools)
  // Explicitly selected optional reads are visible from step one. Do not add
  // host discovery controls or expose any other tool through deferred discovery.
  return tools
    .filter(
      (t) =>
        selected.has(t.definition.name) &&
        permitted.has(t.definition.name) &&
        t.effect === 'read' &&
        !t.confirmEachCall,
    )
    .map((t) => ({ ...t, deferred: false }))
}
