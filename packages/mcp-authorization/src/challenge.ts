import { fail, scopes, webUrl } from './data.ts'

const invalid = 'INVALID_CHALLENGE'

// WWW-Authenticate can combine schemes and parameters. A quoted comma separates neither.
function parts(header: string): string[] {
  const result: string[] = []
  let start = 0
  let quoted = false
  for (let i = 0; i < header.length; i++) {
    if (quoted && header[i] === '\\') i++
    else if (header[i] === '"') quoted = !quoted
    else if (!quoted && header[i] === ',') {
      result.push(header.slice(start, i).trim())
      start = i + 1
    }
  }
  if (quoted) fail(invalid)
  result.push(header.slice(start).trim())
  return result
}

export function challenge(header: unknown) {
  if (typeof header !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(header)) fail(invalid)
  let bearer = false
  let found = false
  const parameters = new Map<string, string>()
  for (let part of parts(header)) {
    if (!/^[!#$%&'*+.^_`|~\w-]+[ \t]*=/.test(part)) {
      const scheme = /^([!#$%&'*+.^_`|~\w-]+)(?:[ \t]+(.+))?$/.exec(part)
      if (!scheme) fail(invalid)
      bearer = scheme[1]!.toLowerCase() === 'bearer'
      if (bearer && found) fail(invalid)
      found ||= bearer
      part = scheme[2] ?? ''
    }
    if (!bearer || !part) continue
    const pair = /^([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(?:([!#$%&'*+.^_`|~\w-]+)|"((?:[^"\\]|\\.)*)")$/.exec(
      part,
    )
    if (!pair) fail(invalid)
    const name = pair[1]!.toLowerCase()
    if (parameters.has(name)) fail(invalid)
    parameters.set(name, pair[2] ?? pair[3]!.replace(/\\(.)/g, '$1'))
  }
  if (!found || (parameters.has('error') && parameters.get('error') !== 'invalid_token')) fail(invalid)
  const metadata = parameters.get('resource_metadata')
  const scope = parameters.get('scope')
  return {
    metadata: metadata === undefined ? undefined : webUrl(metadata, invalid).href,
    scopes: scope === undefined ? undefined : scopes(scope.split(' '), invalid),
  }
}
