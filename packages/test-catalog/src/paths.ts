// Keep path interpretation stable on Windows and POSIX.
const invalidFilename = /[<>:"\\|?*\p{Cc}\p{Cs}]/u
const windowsDevice = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i

export function relativePathParts(path: string): string[] | undefined {
  const parts = path.split('/')
  if (
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.endsWith(' ') ||
        part.endsWith('.') ||
        invalidFilename.test(part) ||
        windowsDevice.test(part),
    )
  )
    return
  return parts
}

export function withoutDotPrefix(path: string): string {
  return path.replace(/^(?:\.\/)+/, '')
}
