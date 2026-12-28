import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { referenceLimits } from '@ih-neo/core'
import { ui, uiText } from './ui-language.mjs'
import {
  conversationTarget,
  externalDrag,
  droppedFiles,
  folderReference,
  mergeReferences,
  pickedReference,
  selectionReference,
} from './composer-references.mjs'
import { beginReferenceGesture } from './reference-gesture.mjs'

// Windows can classify .ts as video/vnd.dlna.mpeg-tts. Only route media supported
// by the native readers. SVG and source files should stay text references.
const video = (file) => /^(?:video\/(?:webm|mp4))$/i.test(file.type) || /\.(?:webm|mp4)$/i.test(file.name)
const picture = (file) =>
  /^image\/(?:png|webp|jpeg|gif)$/i.test(file.type) || /\.(?:png|webp|jpe?g|gif)$/i.test(file.name)

export function useComposerReferences({
  bridge,
  sessionId,
  birth,
  selectionVersion,
  disabled,
  scope,
  editor,
  draft,
  update,
  issue,
  addImages,
  addVideo,
  hasImages,
  hasVideo,
  locked,
  closeDrawer,
}) {
  const [hover, setHover] = useState('')
  const [pending, setPending] = useState(false)
  const reading = useRef(null)
  const cancelDrag = useRef(null)
  const zone = useRef(null)
  const selectionOwner = useMemo(() => ({ sessionId, birth, selectionVersion }), [bridge, sessionId, birth, selectionVersion])
  const activeSelection = useRef(null)
  useLayoutEffect(() => {
    activeSelection.current = selectionOwner
    function reset() {
      setHover('')
    }
    setPending(false)
    reset()
    window.addEventListener('dragend', reset)
    window.addEventListener('drop', reset)
    return () => {
      activeSelection.current = null
      reading.current = null
      cancelDrag.current?.()
      cancelDrag.current = null
      window.removeEventListener('dragend', reset)
      window.removeEventListener('drop', reset)
    }
  }, [selectionOwner])
  const busy = () => !!reading.current
  function appendSelection(name, text) {
    if (disabled || hasVideo || busy() || locked() || activeSelection.current !== selectionOwner || scope.current?.id !== sessionId)
      return false
    try {
      const references = mergeReferences(draft.current.references, [selectionReference(name, text)])
      const input = editor.current
      const start = input?.selectionStart, end = input?.selectionEnd, direction = input?.selectionDirection
      if (update({ ...draft.current, references }) === false) return false
      issue('')
      closeDrawer()
      input?.focus({ preventScroll: true })
      if (start != null && end != null) input.setSelectionRange?.(start, end, direction)
      return true
    } catch (error) {
      issue(error.message || ui('無法加入這項引用。'))
      return false
    }
  }
  async function read(operation) {
    if (disabled || busy() || locked()) return
    const owner = scope.current
    if (!owner) return
    const token = {}
    reading.current = token
    setPending(true)
    issue('')
    const active = () => scope.current === owner && reading.current === token
    try {
      const result = await operation()
      if (!active() || !result || locked()) return
      const { refs = [], images = [], clip } = result
      if (clip) {
        addVideo(clip)
        return
      }
      if (hasVideo) throw Error(ui('這次請單獨傳送影片。'))
      const refsNext = refs.length ? mergeReferences(draft.current.references, refs) : undefined
      if (images.length && !(await addImages(images))) return
      if (!active()) return
      if (refsNext) {
        update({ ...draft.current, references: refsNext })
        closeDrawer()
      }
      editor.current?.focus({ preventScroll: true })
    } catch (error) {
      if (active()) issue(error.message || ui('無法加入這項引用。'))
    } finally {
      if (reading.current === token) {
        reading.current = null
        setPending(false)
      }
    }
  }
  function addFiles(files, entries = []) {
    if (!files.length && !entries.length) return
    return read(async () => {
      if (files.some((f) => !f)) throw Error(ui('無法加入這項引用。'))
      if (files.some(video)) {
        if (files.length !== 1 || entries.length || hasImages || draft.current.references?.length)
          throw Error(ui('請單獨選取一段影片。'))
        return { clip: files[0] }
      }
      const images = files.filter(picture)
      const documents = files.filter((file) => !picture(file))
      if (entries.length + documents.length > referenceLimits.count)
        throw Error(uiText('每則訊息最多引用 {count} 個項目。', { count: referenceLimits.count }))
      return {
        images,
        refs: await Promise.all([
          ...documents.map((file) => pickedReference(bridge, file)),
          ...entries.map(({ file, entry }) => pickedReference(bridge, file, entry)),
        ]),
      }
    })
  }
  const chooseFolder = () =>
    read(async () => {
      const picked = await bridge.request('composer/choose-folder')
      return (
        picked && {
          refs: [
            picked.path ? { kind: 'folder', name: picked.path } : folderReference(picked.name, picked.names),
          ],
        }
      )
    })
  function attach(source) {
    return read(async () => ({
      refs: [source.kind === 'conversation' ? source : { kind: source.kind, name: source.path }],
    }))
  }
  function remove(index) {
    if (disabled || busy() || locked()) return
    const { references = [], ...rest } = draft.current
    const next = references.filter((_, i) => i !== index)
    update(next.length ? { ...rest, references: next } : rest)
    issue('')
    editor.current?.focus({ preventScroll: true })
  }
  function over(e) {
    if (!externalDrag(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    const accept = !disabled && !busy() && !locked()
    e.dataTransfer.dropEffect = accept ? 'copy' : 'none'
    if (accept) setHover('external')
  }
  return {
    selectionDraft: { sessionId, owner: selectionOwner, disabled: disabled || pending || hasVideo, append: appendSelection },
    hover,
    pending,
    busy,
    remove,
    addFiles,
    chooseFolder,
    attach,
    conversation: (row) => attach(conversationTarget(row)),
    drag(event, source, label) {
      if (disabled || busy() || locked()) return
      cancelDrag.current?.()
      cancelDrag.current = beginReferenceGesture(
        event,
        zone.current,
        label,
        (over) => setHover(over ? source.kind : ''),
        () => void attach(source),
      )
    },
    area: {
      ref: zone,
      onDragOver: over,
      onDragEnter: over,
      onDragLeave(e) {
        if (!e.relatedTarget?.nodeType || !e.currentTarget.contains(e.relatedTarget)) setHover('')
      },
      onDrop(e) {
        if (!externalDrag(e.dataTransfer)) return
        setHover('')
        e.preventDefault()
        e.stopPropagation()
        const { files, entries } = droppedFiles(e.dataTransfer)
        void addFiles(files, entries)
      },
    },
  }
}
