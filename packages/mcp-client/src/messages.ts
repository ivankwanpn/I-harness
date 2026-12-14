import {
  currentVersion,
  McpClientError,
  type JsonObject,
  type JsonValue,
  type McpContent,
  type McpInputRequiredResult,
  type McpLegacyVersion,
  type McpReadResourceResult,
  type McpResource,
  type McpResourceContents,
  type McpServer,
  type McpTool,
  type McpToolResult,
} from './types.ts'

// The transport supplies JSON values. Validate the MCP fields used by the session.
export const object = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const string = (v: unknown): v is string => typeof v === 'string'
const optionalString = (v: unknown) => v === undefined || string(v)
const optionalObject = (v: unknown) => v === undefined || object(v)

function capabilitiesOf(raw: JsonObject): McpServer['capabilities'] {
  const capabilities = raw.capabilities
  if (!object(capabilities) || !optionalString(raw.instructions)) {
    throw new McpClientError('protocol', 'Invalid MCP server capabilities or instructions.')
  }
  const tools = capabilities.tools
  if (
    tools !== undefined &&
    (!object(tools) || (tools.listChanged !== undefined && typeof tools.listChanged !== 'boolean'))
  ) {
    throw new McpClientError('protocol', 'Invalid MCP tools capability.')
  }
  const resources = capabilities.resources
  if (
    resources !== undefined &&
    (!object(resources) ||
      (resources.listChanged !== undefined && typeof resources.listChanged !== 'boolean') ||
      (resources.subscribe !== undefined && typeof resources.subscribe !== 'boolean'))
  ) {
    throw new McpClientError('protocol', 'Invalid MCP resources capability.')
  }
  return capabilities
}

function identity(v: unknown): v is NonNullable<McpServer['serverInfo']> {
  return object(v) && string(v.name) && string(v.version)
}

export function readLegacyServer(raw: JsonObject, versions: readonly McpLegacyVersion[]): McpServer {
  if (!string(raw.protocolVersion)) throw new McpClientError('protocol', 'Missing MCP protocol version.')
  if (!(versions as readonly string[]).includes(raw.protocolVersion)) {
    throw new McpClientError(
      'unsupported-version',
      'Unsupported MCP protocol version: ' + raw.protocolVersion,
    )
  }
  capabilitiesOf(raw)
  if (!identity(raw.serverInfo)) throw new McpClientError('protocol', 'Invalid initialize serverInfo.')
  return raw as McpServer
}

function checkCacheable(raw: JsonObject): 'public' | 'private' {
  if (
    raw.resultType !== 'complete' ||
    !optionalObject(raw._meta) ||
    (raw.cacheScope !== 'public' && raw.cacheScope !== 'private') ||
    typeof raw.ttlMs !== 'number' ||
    !Number.isFinite(raw.ttlMs) ||
    raw.ttlMs < 0
  ) {
    throw new McpClientError('protocol', 'Expected a complete MCP result with ttlMs and cacheScope.')
  }
  return raw.cacheScope
}

export function readDiscovery(raw: JsonObject): McpServer {
  checkCacheable(raw)
  if (!Array.isArray(raw.supportedVersions) || !raw.supportedVersions.every(string)) {
    throw new McpClientError('protocol', 'Invalid server/discover supportedVersions.')
  }
  if (!raw.supportedVersions.includes(currentVersion)) {
    throw new McpClientError('unsupported-version', 'Discovery did not advertise ' + currentVersion + '.')
  }
  const info = object(raw._meta) ? raw._meta['io.modelcontextprotocol/serverInfo'] : undefined
  if (info !== undefined && !identity(info))
    throw new McpClientError('protocol', 'Invalid discovery serverInfo.')
  // Only result metadata identifies a modern server. Identity is optional.
  const { serverInfo: _unused, ...fields } = raw
  return {
    ...fields,
    protocolVersion: currentVersion,
    capabilities: capabilitiesOf(raw),
    ...(info !== undefined && { serverInfo: info }),
  } as McpServer
}

function toolSchema(value: unknown): boolean {
  return (
    object(value) &&
    value.type === 'object' &&
    optionalObject(value.properties) &&
    (value.required === undefined || (Array.isArray(value.required) && value.required.every(string)))
  )
}

function isTool(value: unknown, modern: boolean): value is McpTool {
  if (
    !object(value) ||
    !string(value.name) ||
    !value.name.length ||
    !toolSchema(value.inputSchema) ||
    !optionalString(value.title) ||
    !optionalString(value.description) ||
    !optionalObject(value.annotations) ||
    (value.outputSchema !== undefined &&
      !(modern ? object(value.outputSchema) : toolSchema(value.outputSchema)))
  )
    return false
  const execution = value.execution
  return (
    execution === undefined ||
    (object(execution) &&
      (execution.taskSupport === undefined ||
        execution.taskSupport === 'optional' ||
        execution.taskSupport === 'forbidden' ||
        execution.taskSupport === 'required'))
  )
}

export function readToolPage(
  raw: JsonObject,
  modern: boolean,
): { items: readonly McpTool[]; nextCursor?: string } {
  if (modern) checkCacheable(raw)
  if (
    !Array.isArray(raw.tools) ||
    !raw.tools.every((t) => isTool(t, modern)) ||
    !optionalString(raw.nextCursor)
  ) {
    throw new McpClientError('protocol', 'Invalid tools/list result.')
  }
  return { items: raw.tools, nextCursor: raw.nextCursor as string | undefined }
}

function isContent(value: unknown): value is McpContent {
  if (!object(value)) return false
  switch (value.type) {
    case 'text':
      return string(value.text)
    case 'image':
    case 'audio':
      return string(value.mimeType) && string(value.data)
    case 'resource_link':
      return string(value.uri) && string(value.name)
    case 'resource':
      return (
        object(value.resource) &&
        string(value.resource.uri) &&
        (string(value.resource.text) || string(value.resource.blob))
      )
    default:
      return false
  }
}

function readInputRequired(raw: JsonObject): McpInputRequiredResult {
  if (
    !optionalObject(raw._meta) ||
    !optionalString(raw.requestState) ||
    !optionalObject(raw.inputRequests) ||
    (raw.requestState === undefined && raw.inputRequests === undefined)
  ) {
    throw new McpClientError('protocol', 'Invalid input_required result.')
  }
  // This client declares no roots, elicitation or sampling capabilities on the request.
  if (object(raw.inputRequests) && Object.keys(raw.inputRequests).length) {
    throw new McpClientError('unsupported-capability', 'Peer requested unadvertised client input.')
  }
  return { ...raw, resultType: 'input_required' }
}

export function readToolResult(raw: JsonObject, modern: boolean): McpToolResult {
  if (!optionalObject(raw._meta)) throw new McpClientError('protocol', 'Invalid tools/call metadata.')
  if (modern && raw.resultType === 'input_required') return readInputRequired(raw)
  if ((modern || raw.resultType !== undefined) && raw.resultType !== 'complete') {
    throw new McpClientError('protocol', 'Unrecognized tools/call resultType.')
  }
  if (
    !Array.isArray(raw.content) ||
    !raw.content.every(isContent) ||
    (!modern && !optionalObject(raw.structuredContent)) ||
    (raw.isError !== undefined && typeof raw.isError !== 'boolean')
  ) {
    throw new McpClientError('protocol', 'Invalid tools/call result.')
  }
  return { ...raw, resultType: 'complete', isError: raw.isError === true, content: raw.content }
}

// Validate absolute identifiers without resolving them or using a normalized URL as the wire value.
function isResourceUri(value: unknown): value is string {
  return string(value) && !/[\s\\<>"{}|^\x00-\x1f\x7f]|%(?![\da-f]{2})/i.test(value) && URL.canParse(value)
}

function isIcon(value: unknown): boolean {
  return (
    object(value) &&
    isResourceUri(value.src) &&
    optionalString(value.mimeType) &&
    (value.sizes === undefined || (Array.isArray(value.sizes) && value.sizes.every(string))) &&
    (value.theme === undefined || value.theme === 'light' || value.theme === 'dark')
  )
}

function isResource(value: unknown): value is McpResource {
  if (
    !object(value) ||
    !isResourceUri(value.uri) ||
    !string(value.name) ||
    !value.name.trim() ||
    !optionalString(value.title) ||
    !optionalString(value.description) ||
    !optionalString(value.mimeType) ||
    !optionalObject(value._meta) ||
    (value.size !== undefined &&
      !(typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0)) ||
    (value.icons !== undefined && !(Array.isArray(value.icons) && value.icons.every(isIcon)))
  ) {
    return false
  }
  if (value.annotations === undefined) return true
  if (!object(value.annotations)) return false
  const { audience, priority, lastModified } = value.annotations
  return (
    (audience === undefined ||
      (Array.isArray(audience) && audience.every((role) => role === 'user' || role === 'assistant'))) &&
    (priority === undefined || (typeof priority === 'number' && priority >= 0 && priority <= 1)) &&
    optionalString(lastModified)
  )
}

function checkResourceResult(raw: JsonObject, modern: boolean) {
  if (modern) {
    const scope = checkCacheable(raw)
    if (!Number.isInteger(raw.ttlMs))
      throw new McpClientError('protocol', 'Expected an integer resource ttlMs.')
    return scope
  }
  if (
    !optionalObject(raw._meta) ||
    (raw.resultType !== undefined && raw.resultType !== 'complete') ||
    (raw.ttlMs !== undefined &&
      !(typeof raw.ttlMs === 'number' && Number.isInteger(raw.ttlMs) && raw.ttlMs >= 0)) ||
    (raw.cacheScope !== undefined && raw.cacheScope !== 'public' && raw.cacheScope !== 'private')
  ) {
    throw new McpClientError('protocol', 'Invalid MCP resource result metadata.')
  }
}

export function readResourcePage(raw: JsonObject, modern: boolean) {
  const cacheScope = checkResourceResult(raw, modern)
  if (!Array.isArray(raw.resources) || !raw.resources.every(isResource) || !optionalString(raw.nextCursor)) {
    throw new McpClientError('protocol', 'Invalid resources/list result.')
  }
  return {
    items: raw.resources,
    nextCursor: raw.nextCursor as string | undefined,
    cacheScope,
  }
}

function isResourceContents(value: unknown): value is McpResourceContents {
  if (
    !object(value) ||
    !isResourceUri(value.uri) ||
    !optionalString(value.mimeType) ||
    !optionalObject(value._meta)
  ) {
    return false
  }
  if (value.text !== undefined) return string(value.text) && value.blob === undefined
  // Check the base64 shape in place. Do not allocate a second copy of binary payloads.
  return string(value.blob) && value.blob.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value.blob)
}

export function readResourceResult(raw: JsonObject, modern: boolean): McpReadResourceResult {
  if (modern && raw.resultType === 'input_required') return readInputRequired(raw)
  checkResourceResult(raw, modern)
  if (!Array.isArray(raw.contents) || !raw.contents.every(isResourceContents)) {
    throw new McpClientError('protocol', 'Invalid resources/read result.')
  }
  return { ...raw, resultType: 'complete', contents: raw.contents }
}

// Property order has no significance when checking an overlapping page.
export function sameDefinition(a: JsonObject, b: JsonObject): boolean {
  const ordered = (_key: string, v: unknown) =>
    object(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v
  return JSON.stringify(a, ordered) === JSON.stringify(b, ordered)
}

/** Snapshot caller-owned arguments before handing them to an asynchronous writer. */
export function copyArguments(value: JsonObject): JsonObject {
  const parents = new Set<object>()
  function copy(v: unknown): JsonValue {
    if (v === null || string(v) || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))
      return v
    if (typeof v !== 'object' || parents.has(v)) throw new TypeError('Expected acyclic JSON values.')
    parents.add(v)
    let result: JsonValue
    if (Array.isArray(v)) result = Array.from(v, copy)
    else {
      const prototype = Object.getPrototypeOf(v)
      if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
        throw new TypeError('Expected a JSON object.')
      result = Object.fromEntries(Object.entries(v).map(([key, child]) => [key, copy(child)]))
    }
    parents.delete(v)
    return result
  }
  try {
    if (!object(value)) throw new TypeError('Expected an object of named arguments.')
    return copy(value) as JsonObject
  } catch (cause) {
    throw new McpClientError('invalid-argument', 'Tool arguments must be a JSON object.', { cause })
  }
}
