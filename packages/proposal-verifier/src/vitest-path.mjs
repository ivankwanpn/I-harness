export function isVitestRelativePath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    /[:\\\p{Cc}\p{Cs}]/u.test(value) ||
    Buffer.byteLength(value) > 4096
  )
    return false
  return value
    .split('/')
    .every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase()) && Buffer.byteLength(part) <= 255)
}
