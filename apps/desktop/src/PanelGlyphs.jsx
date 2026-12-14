// Four 16px glyphs from OpenCode v2.4.2, packages/ui/src/icons/catalog.ts (MIT).
import React from 'react'
const shapes = {
  review: (
    <>
      <path
        d="M4.5 6.5H8M8 6.5H11.5M8 6.5V3M8 6.5V10"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
      <path d="M4.5 12.5H11.5" strokeLinecap="round" strokeLinejoin="round" stroke="currentColor" />
    </>
  ),
  globe: (
    <>
      <path
        d="M14.5 8C14.5 11.5899 11.5899 14.5 8 14.5C4.41015 14.5 1.5 11.5899 1.5 8C1.5 4.41015 4.41015 1.5 8 1.5C11.5899 1.5 14.5 4.41015 14.5 8Z"
        stroke="currentColor"
      />
      <path d="M1.5 8H14.5" strokeLinecap="round" strokeLinejoin="round" stroke="currentColor" />
      <path
        d="M8 1.5C6.5 3 5.5 5.5 5.5 8C5.5 10.5 6.5 13 8 14.5C9.5 13 10.5 10.5 10.5 8C10.5 5.5 9.5 3 8 1.5Z"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  terminal: (
    <>
      <path
        d="M4.5 11.5L7.5 8.5L4.5 5.5M11.5 11.5H8.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
      <path
        d="M1.5 14.25V1.75C1.5 1.61193 1.61193 1.5 1.75 1.5H14.25C14.3881 1.5 14.5 1.61193 14.5 1.75V14.25C14.5 14.3881 14.3881 14.5 14.25 14.5H1.75C1.61193 14.5 1.5 14.3881 1.5 14.25Z"
        strokeLinecap="round"
        stroke="currentColor"
      />
    </>
  ),
  folder: (
    <>
      <path
        d="M1.5 13.5V2.5H5.5L8.5 5.5H14.5V13.5H1.5Z"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
}
export function panelGlyph(name) {
  return function PanelGlyph({ size = 16, ...props }) {
    return (
      <svg viewBox="0 0 16 16" width={size} height={size} fill="none" aria-hidden="true" {...props}>
        {shapes[name]}
      </svg>
    )
  }
}
