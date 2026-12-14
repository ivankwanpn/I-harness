import React from 'react'
export function MatchedText({ text, offset, length }) {
  const bytes = new TextEncoder().encode(text)
  const decode = (b) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b)
  return (
    <>
      {decode(bytes.subarray(0, offset))}
      <mark>{decode(bytes.subarray(offset, offset + length))}</mark>
      {decode(bytes.subarray(offset + length))}
    </>
  )
}
