import { describe, expect, it } from 'vitest'
import { rendererDiagnosticInput } from '../src/SessionDiagnostics.jsx'

const birth = 'a'.repeat(64)
const otherBirth = 'b'.repeat(64)
const selection = { profile: 'one', model: 'swift', reasoningEffort: 'low' }
const image = {
  sha256: 'c'.repeat(64),
  mediaType: 'image/png',
  bytes: 12,
  width: 2,
  height: 3,
  name: 'shot.png',
}

describe('rendererDiagnosticInput', () => {
  it('reports only the local composer state without a pending attempt', () => {
    expect(rendererDiagnosticInput()).toEqual({ composer: 'empty' })
    expect(rendererDiagnosticInput({ text: '' })).toEqual({ composer: 'empty' })
    expect(rendererDiagnosticInput({ text: 'unsent' })).toEqual({ composer: 'editing' })
    expect(rendererDiagnosticInput({ text: '', attachmentCount: 1 })).toEqual({ composer: 'editing' })
    expect(rendererDiagnosticInput({ text: 'unsent', attempt: null, birth })).toEqual({
      composer: 'editing',
    })
  })

  it('passes a bounded submit attempt copy to the host without image bytes', () => {
    const payload = {
      text: 'pending input',
      inputId: 'input-1',
      selection: { ...selection, protocol: 'private-extra', label: 'private label' },
      approval: 'ask-all',
      images: [{ ...image, dataBase64: 'PRIVATE_IMAGE_BYTES', blob: { private: true } }],
      mode: 'workspace',
      attemptBirth: birth,
    }
    const attempt = { kind: 'submit', id: 'input-1', payload }
    const input = rendererDiagnosticInput({
      text: payload.text,
      attachmentCount: 1,
      attempt,
      birth,
    })
    expect(input).toEqual({
      composer: 'attempted',
      draft: {
        inputId: 'input-1',
        text: 'pending input',
        attemptBirth: birth,
        images: [image],
        selection,
        approval: 'ask-all',
      },
    })
    // The copy is independent of later payload mutation and never carries extra fields.
    payload.selection.model = 'changed'
    payload.images[0].sha256 = 'd'.repeat(64)
    expect(input.draft.selection).toEqual(selection)
    expect(input.draft.images).toEqual([image])
    expect(JSON.stringify(input)).not.toContain('PRIVATE_IMAGE_BYTES')
    expect(JSON.stringify(input)).not.toContain('private-extra')
    expect(input.draft).not.toHaveProperty('mode')
    expect(input.draft).not.toHaveProperty('blob')
    expect(input.draft).not.toHaveProperty('dataBase64')
  })

  it('keeps an image-only submit comparable and omits absent optional metadata', () => {
    const attempt = {
      kind: 'submit',
      id: 'image-only',
      payload: { inputId: 'image-only', text: '', images: [image], attemptBirth: birth },
    }
    expect(rendererDiagnosticInput({ attempt, birth })).toEqual({
      composer: 'attempted',
      draft: { inputId: 'image-only', text: '', attemptBirth: birth, images: [image] },
    })
    const plain = {
      kind: 'submit',
      id: 'plain',
      payload: { inputId: 'plain', text: 'plain', attemptBirth: birth },
    }
    expect(rendererDiagnosticInput({ attempt: plain, birth }).draft).toEqual({
      inputId: 'plain',
      text: 'plain',
      attemptBirth: birth,
    })
  })

  it('preserves a direct model selection whose profile is null', () => {
    const direct = { profile: null, model: 'direct' }
    const attempt = {
      kind: 'submit',
      id: 'direct-input',
      payload: { inputId: 'direct-input', text: 'direct', selection: direct, attemptBirth: birth },
    }
    expect(rendererDiagnosticInput({ attempt, birth }).draft).toEqual({
      inputId: 'direct-input',
      text: 'direct',
      attemptBirth: birth,
      selection: { profile: null, model: 'direct' },
    })
  })

  it.each([
    ['steer', 'steerId'],
    ['aside', 'asideId'],
  ])('passes a %s attempt with its original turn start', (kind, field) => {
    const attempt = {
      kind,
      id: 'control-1',
      payload: {
        text: 'control text',
        [field]: 'control-1',
        ifStartedAt: 4,
        attemptBirth: birth,
        selection,
        approval: 'full-access',
        images: [image],
      },
    }
    expect(rendererDiagnosticInput({ text: 'control text', attempt, birth })).toEqual({
      composer: 'attempted',
      draft: {
        [field]: 'control-1',
        text: 'control text',
        attemptBirth: birth,
        ifStartedAt: 4,
      },
    })
  })

  it('withholds the draft when its generation cannot be compared with the visible session', () => {
    const attempt = {
      kind: 'submit',
      id: 'input-1',
      payload: { inputId: 'input-1', text: 'pending', attemptBirth: birth },
    }
    expect(rendererDiagnosticInput({ attempt, birth: otherBirth })).toEqual({ composer: 'attempted' })
    expect(rendererDiagnosticInput({ attempt, birth: undefined })).toEqual({ composer: 'attempted' })
  })

  it('binds an attempt submitted before the first generation existed to the visible birth', () => {
    const attempt = {
      kind: 'submit',
      id: 'first-input',
      payload: { inputId: 'first-input', text: 'first', selection, images: [image] },
    }
    expect(rendererDiagnosticInput({ attempt, birth })).toEqual({
      composer: 'attempted',
      draft: {
        inputId: 'first-input',
        text: 'first',
        attemptBirth: birth,
        images: [image],
        selection,
      },
    })
  })

  it('does not pass a receipt draft for malformed or inconsistent attempt metadata', () => {
    const good = {
      kind: 'submit',
      id: 'input-1',
      payload: { inputId: 'input-1', text: 'pending', attemptBirth: birth },
    }
    for (const attempt of [
      { ...good, kind: 'unknown' },
      { ...good, id: '' },
      { ...good, id: 'other' },
      { ...good, payload: null },
      { ...good, payload: { ...good.payload, text: undefined } },
    ])
      expect(rendererDiagnosticInput({ attempt, birth })).toEqual({ composer: 'attempted' })
  })
})
