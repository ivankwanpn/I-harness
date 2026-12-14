import { object } from './messages.ts'
import { McpHttpError, type JsonObject, type McpTool } from './types.ts'

type Binding = { path: string[]; field: string; type: 'string' | 'integer' | 'boolean' }
const dataKeywords = new Set(['default', 'const', 'enum', 'examples'])
const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

// Only a chain of properties gives a fixed argument path. Still visit other subschemas
// to reject annotations buried under an array, a composition keyword or a definition.
function bindingsFor(tool: McpTool): Binding[] | null {
  const bindings: Binding[] = []
  const fields = new Set<string>()
  function visit(schema: unknown, path: string[] | undefined, depth: number): boolean {
    if (depth > 64) return false
    if (Array.isArray(schema)) return schema.every((item) => visit(item, undefined, depth + 1))
    if (!object(schema)) return true
    const field = schema['x-mcp-header']
    if (field !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== 'null') : [schema.type]
      const type = types[0]
      if (
        !path?.length ||
        typeof field !== 'string' ||
        !token.test(field) ||
        fields.has(field.toLowerCase()) ||
        types.length !== 1 ||
        (type !== 'string' && type !== 'integer' && type !== 'boolean')
      )
        return false
      fields.add(field.toLowerCase())
      bindings.push({ field, path, type })
    }
    for (const [key, child] of Object.entries(schema)) {
      if (dataKeywords.has(key)) continue
      if (key === 'properties' && object(child)) {
        for (const [name, property] of Object.entries(child)) {
          if (!visit(property, path && [...path, name], depth + 1)) return false
        }
      } else if (!visit(child, undefined, depth + 1)) return false
    }
    return true
  }
  return visit(tool.inputSchema, [], 0) ? bindings : null
}

function encoded(value: string): string {
  if (
    /^[\x20-\x7e]*$/.test(value) &&
    value === value.trim() &&
    !(value.startsWith('=?base64?') && value.endsWith('?='))
  )
    return value
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return '=?base64?' + btoa(binary) + '?='
}

/** One immutable snapshot of the header rules per completed modern tools/list. */
export class HttpHeaders {
  private rules = new Map<string, Binding[] | null>()

  prepare(tools: readonly McpTool[]): readonly McpTool[] {
    this.rules = new Map(tools.map((tool) => [tool.name, bindingsFor(tool)]))
    return tools.filter((tool) => this.rules.get(tool.name) !== null)
  }

  apply(headers: Headers, method: string, params?: JsonObject): void {
    headers.set('Mcp-Method', method)
    if (method !== 'tools/call' && method !== 'resources/read' && method !== 'prompts/get') return
    const name = method === 'resources/read' ? params?.uri : params?.name
    if (typeof name !== 'string') throw new McpHttpError('invalid-argument', 'Missing MCP request name.')
    headers.set('Mcp-Name', encoded(name))
    if (method !== 'tools/call') return
    const bindings = this.rules.get(name)
    if (bindings === null) throw new McpHttpError('invalid-argument', 'Invalid MCP tool header annotations.')
    for (const { path, field, type } of bindings ?? []) {
      let value: unknown = params?.arguments
      for (const key of path) value = object(value) && Object.hasOwn(value, key) ? value[key] : undefined
      if (value === undefined || value === null) continue
      if (type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== type) {
        throw new McpHttpError('invalid-argument', 'Invalid MCP tool header argument.')
      }
      headers.set('Mcp-Param-' + field, encoded(String(value)))
    }
  }
}
