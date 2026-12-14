import type { ToolDefinition } from '@ih-neo/contracts'

// The Responses subscription can promote optional JSON properties to required
// ones. Represent absence explicitly on this wire, then restore omission only
// for the exact fields whose schema we changed. Never repair a supplied pin.
type Schema = Readonly<Record<string, unknown>>
type Codec = { schema: Schema; decode(value: unknown): unknown }
const object = (v: unknown): v is Schema => !!v && typeof v === 'object' && !Array.isArray(v)
const identity = (v: unknown) => v

function optionalField(item: Schema) {
  const types = Array.isArray(item.type) ? item.type : [item.type]
  const supported = ['string', 'integer', 'boolean', 'number', 'array', 'object']
  if (!types.length || types.some((type) => typeof type !== 'string' || !supported.includes(type))) return
  if (['oneOf', 'anyOf', 'allOf', 'const', 'not', '$ref'].some((k) => Object.hasOwn(item, k))) return
  return {
    ...item,
    type: [...types, 'null'],
    ...(Array.isArray(item.enum) && { enum: [...item.enum.filter((v) => v !== null), null] }),
  }
}

function codec(schema: Schema): Codec {
  if (schema.type === 'array' && object(schema.items)) {
    const item = codec(schema.items)
    return item.schema === schema.items
      ? { schema, decode: identity }
      : {
          schema: { ...schema, items: item.schema },
          decode: (v) => (Array.isArray(v) ? v.map(item.decode) : v),
        }
  }
  if (schema.type !== 'object' || !object(schema.properties)) return { schema, decode: identity }
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const optional = new Set<string>()
  const decoders = new Map<string, Codec['decode']>()
  const entries = Object.entries(schema.properties).map(([key, original]) => {
    if (!object(original)) return [key, original]
    const field = codec(original)
    if (field.schema !== original) decoders.set(key, field.decode)
    if (!required.has(key)) {
      const nullable = optionalField(field.schema)
      if (nullable) {
        optional.add(key)
        required.add(key)
        return [key, nullable]
      }
    }
    return [key, field.schema]
  })
  if (!optional.size && !decoders.size) return { schema, decode: identity }
  return {
    schema: { ...schema, properties: Object.fromEntries(entries), required: [...required] },
    decode(value) {
      if (!object(value)) return value
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key, v]) => !(v === null && optional.has(key)))
          .map(([key, v]) => [key, (decoders.get(key) ?? identity)(v)]),
      )
    },
  }
}

export function subscriptionTools(input: readonly ToolDefinition[]) {
  const decoders = new Map<string, Codec['decode']>()
  const tools = input.map((t) => {
    const c = codec(t.inputSchema)
    if (c.schema === t.inputSchema) return t
    decoders.set(t.name, c.decode)
    return { ...t, inputSchema: c.schema }
  })
  return { tools, decode: (name: string, args: unknown) => (decoders.get(name) ?? identity)(args) }
}
