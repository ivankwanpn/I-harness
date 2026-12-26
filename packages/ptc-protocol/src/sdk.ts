/**
 * Generates a self-contained guest SDK source from trusted descriptors.
 *
 * The generated code has no host references: every call passes through the
 * injected sendCall callback, and both arguments and results are copied as
 * strict guest JSON. Generation is not a sandbox and does not load the code.
 */
import { parseToolDescriptors, type PtcJsonSchema, type PtcToolDescriptor } from './tool.ts'
import type { PtcJsonObject, PtcJsonValue } from './json.ts'
import type { PtcCallResultFrame, PtcToolErrorCode } from './protocol.ts'

export type PtcGuestSdkErrorCode =
  | 'invalid-argument'
  | 'protocol-error'
  | 'invalid-result'
  | 'bridge-error'

export interface PtcGuestCallRequest {
  readonly callId: string
  readonly tool: string
  readonly args: PtcJsonObject
}

export type PtcGuestSendCall = (request: PtcGuestCallRequest) => Promise<PtcCallResultFrame>

export class PtcToolCallError extends Error {
  readonly code: PtcToolErrorCode | PtcGuestSdkErrorCode | string
  readonly toolCode?: string
  readonly tool: string
  readonly callId: string | null

  constructor(code: string, message: string, tool: string, callId: string | null, toolCode?: string) {
    super(message)
    this.name = 'PtcToolCallError'
    this.code = code
    if (toolCode !== undefined) this.toolCode = toolCode
    this.tool = tool
    this.callId = callId
  }
}

export interface PtcGeneratedSdk {
  /** A JavaScript expression that evaluates to createPtcTools(sendCall). */
  readonly javascript: string
  /** Declaration source for TypeScript guests. */
  readonly typescript: string
}

function safeDescription(description: string): string {
  return description.replace(/\*\//g, '*\\/').replace(/[\r\n\u2028\u2029]+/g, ' ')
}

function tsType(schema: PtcJsonSchema): string {
  if ('anyOf' in schema) return '(' + schema.anyOf.map(tsType).join(' | ') + ')'
  switch (schema.type) {
    case 'null':
      return 'null'
    case 'boolean':
      return 'boolean'
    case 'string':
      return schema.enum ? schema.enum.map((v) => JSON.stringify(v)).join(' | ') : 'string'
    case 'number':
    case 'integer':
      return 'number'
    case 'array':
      return `readonly (${tsType(schema.items)})[]`
    case 'object': {
      const properties = schema.properties ?? {}
      const required = new Set(schema.required ?? [])
      const keys = Object.keys(properties)
      if (schema.additionalProperties === true && keys.length === 0) {
        return 'Readonly<Record<string, PtcJsonValue>>'
      }
      if (keys.length === 0) return 'Readonly<Record<string, never>>'
      const fields = keys.map((key) => {
        const optional = required.has(key) ? '' : '?'
        return `readonly ${JSON.stringify(key)}${optional}: ${tsType(properties[key] as PtcJsonSchema)};`
      })
      const closed = `{ ${fields.join(' ')} }`
      return schema.additionalProperties === true
        ? `(${closed} & Readonly<Record<string, PtcJsonValue>>)`
        : closed
    }
  }
}

const JS_RUNTIME_PREFIX = String.raw`(function () {
  "use strict";
  var hasOwn = Object.prototype.hasOwnProperty;
  var forbidden = ["__proto__", "constructor", "prototype"];
  var MAX_SDK_DEPTH = 1024;

  class PtcToolCallError extends Error {
    constructor(code, message, tool, callId, toolCode) {
      super(message);
      this.name = "PtcToolCallError";
      this.code = code;
      if (typeof toolCode === "string") this.toolCode = toolCode;
      this.tool = tool;
      this.callId = callId;
    }
  }

  function invalidArgument(message) {
    return new PtcToolCallError("invalid-argument", message, null, null);
  }

  function wellFormed(text) {
    for (var index = 0; index < text.length; index += 1) {
      var code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        var low = text.charCodeAt(index + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
        index += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return false;
      }
    }
    return true;
  }

  function cloneJson(value, path, depth, ancestors) {
    if (depth > MAX_SDK_DEPTH) throw invalidArgument("JSON value is nested too deeply");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      if (!wellFormed(value)) throw invalidArgument("string contains a lone surrogate at " + path);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw invalidArgument("number must be finite at " + path);
      return value === 0 ? 0 : value;
    }
    if (typeof value !== "object") {
      throw invalidArgument("unsupported JSON value type at " + path + ": " + typeof value);
    }
    if (ancestors.indexOf(value) !== -1) throw invalidArgument("cyclic JSON value at " + path);
    ancestors.push(value);
    try {
      var output, index, descriptor, key, keys;
      if (Array.isArray(value)) {
        if (Object.getOwnPropertySymbols(value).length !== 0) {
          throw invalidArgument("arrays must not have symbol keys at " + path);
        }
        if (Object.getOwnPropertyNames(value).length !== value.length + 1) {
          throw invalidArgument("arrays must be dense with no extra properties at " + path);
        }
        output = [];
        for (index = 0; index < value.length; index += 1) {
          descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor || !descriptor.enumerable || !hasOwn.call(descriptor, "value") || descriptor.get || descriptor.set) {
            throw invalidArgument("arrays must contain own enumerable data properties at " + path);
          }
          output.push(cloneJson(descriptor.value, path + "[" + index + "]", depth + 1, ancestors));
        }
        return output;
      }
      var prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw invalidArgument("only plain objects and arrays are JSON values at " + path);
      }
      keys = Object.getOwnPropertyNames(value);
      if (Object.getOwnPropertySymbols(value).length !== 0) {
        throw invalidArgument("objects must not have symbol keys at " + path);
      }
      output = Object.create(null);
      for (index = 0; index < keys.length; index += 1) {
        key = keys[index];
        if (forbidden.indexOf(key) !== -1) throw invalidArgument("forbidden key at " + path + ": " + key);
        if (!wellFormed(key)) throw invalidArgument("key contains a lone surrogate at " + path);
        descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable || !hasOwn.call(descriptor, "value") || descriptor.get || descriptor.set) {
          throw invalidArgument("objects must contain own enumerable data properties at " + path + "." + key);
        }
        output[key] = cloneJson(descriptor.value, path + "." + key, depth + 1, ancestors);
      }
      return output;
    } finally {
      ancestors.pop();
    }
  }

  function createPtcTools(sendCall) {
    if (typeof sendCall !== "function") throw new TypeError("sendCall must be a function");
    var nextId = 0;
    var tools = Object.create(null);
`

const JS_RUNTIME_SUFFIX = String.raw`
    return Object.freeze(tools);
  }

  return createPtcTools;
})()`

function jsTool(name: string): string {
  const literal = JSON.stringify(name)
  return String.raw`
    tools[${literal}] = async function (args) {
      var input = args === undefined ? Object.create(null) : cloneJson(args, "args", 0, []);
      if (input === null || Array.isArray(input) || typeof input !== "object") {
        throw new PtcToolCallError("invalid-argument", "tool arguments must be a plain object", ${literal}, null);
      }
      nextId += 1;
      var callId = "c" + nextId.toString(36);
      var request = { callId: callId, tool: ${literal}, args: input };
      var result;
      try {
        result = await sendCall(request);
      } catch (cause) {
        if (cause && typeof cause === "object" && typeof cause.code === "string" && typeof cause.message === "string") {
          throw new PtcToolCallError(cause.code, cause.message, ${literal}, callId);
        }
        throw new PtcToolCallError("bridge-error", "sendCall rejected", ${literal}, callId);
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new PtcToolCallError("protocol-error", "sendCall returned an invalid call-result", ${literal}, callId);
      }
      if (result.callId !== callId) {
        throw new PtcToolCallError("protocol-error", "call-result callId does not match the request", ${literal}, callId);
      }
      if (result.status === "success") {
        if (!hasOwn.call(result, "value")) {
          throw new PtcToolCallError("protocol-error", "successful call-result is missing value", ${literal}, callId);
        }
        try {
          return cloneJson(result.value, "result", 0, []);
        } catch (cause) {
          throw new PtcToolCallError("invalid-result", "tool result is not valid structured JSON", ${literal}, callId);
        }
      }
      if (result.status === "error") {
        var error = result.error;
        if (!error || typeof error !== "object" || typeof error.code !== "string" || typeof error.message !== "string" || error.message.length === 0) {
          throw new PtcToolCallError("protocol-error", "error call-result has an invalid error", ${literal}, callId);
        }
        throw new PtcToolCallError(error.code, error.message, ${literal}, callId, error.toolCode);
      }
      throw new PtcToolCallError("protocol-error", "call-result has an unknown status", ${literal}, callId);
    };
`
}

/** Validate descriptors and generate JavaScript + TypeScript guest SDK source. */
export function generateGuestSdk(input: readonly PtcToolDescriptor[]): PtcGeneratedSdk {
  const tools = parseToolDescriptors(input)
  // The alias calls the exact same closure. The broker, approvals, quotas and
  // receipts see one canonical tool; enumeration still lists it once.
  const methods = tools.map(({ name, guestAlias }) => jsTool(name) + (guestAlias
    ? '    Object.defineProperty(tools, ' + JSON.stringify(guestAlias) +
      ', { value: tools[' + JSON.stringify(name) + '] });\n'
    : ''))
  const javascript = [JS_RUNTIME_PREFIX, ...methods, JS_RUNTIME_SUFFIX].join('')
  const declarations: string[] = [
    "import type { PtcCallResultFrame, PtcJsonValue } from '@ih-neo/ptc-protocol';",
    '',
    'export interface PtcGuestBridge {',
    '  sendCall(request: { readonly callId: string; readonly tool: string; readonly args: PtcJsonValue }): Promise<PtcCallResultFrame>;',
    '}',
    '',
    'export interface PtcTools {',
  ]
  for (const tool of tools) {
    const argType = tsType(tool.inputSchema)
    const resultType = tool.outputSchema === undefined ? 'PtcJsonValue' : tsType(tool.outputSchema)
    declarations.push(
      '  /** ' + safeDescription(tool.description) + ' */',
      `  ${JSON.stringify(tool.name)}(args: ${argType}): Promise<${resultType}>;`,
    )
    if (tool.guestAlias)
      declarations.push(`  readonly ${JSON.stringify(tool.guestAlias)}: PtcTools[${JSON.stringify(tool.name)}];`)
  }
  declarations.push(
    '}',
    '',
    "export declare function createPtcTools(sendCall: PtcGuestBridge['sendCall']): PtcTools;",
    '',
  )
  return Object.freeze({ javascript, typescript: declarations.join('\n') })
}
