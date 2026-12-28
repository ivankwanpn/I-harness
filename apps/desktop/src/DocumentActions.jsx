import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Copy, CopyPlus, ExternalLink, FolderOpen, Link2, Monitor, Paperclip } from 'lucide-react'
import actions from './document-actions.cjs'
import { copyMenuText, isMenuKey, RowMenu } from './RowMenu.jsx'
import { displayPath, documentLink, inlineFile } from './document-links.mjs'
import { ui, uiText } from './ui-language.mjs'
import './document-actions.css'

// A menu can outlive the draft lock/state that opened it. Only the current
// composer may accept a reference. Disk actions also check the native owner.
export function useDocumentActions({ view, bridge, references, offline, embedded, report }) {
  const id = view?.sessionId
  const owner = useMemo(() => ({}), [id, view?.birth, view?.selectionVersion, bridge])
  const live = useRef(null)
  const [notice, setNotice] = useState(null)
  useLayoutEffect(() => {
    live.current = { owner, references, offline, source: view?.fileSourceKind }
    return () => { live.current = null }
  })
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 1800)
    return () => clearTimeout(timer)
  }, [notice])

  const available = () => id && live.current?.owner === owner && !live.current.offline
  async function act(work, copied = false) {
    if (!available()) return
    try {
      await work()
      if (copied && available()) setNotice({ owner, text: ui('已複製') })
    } catch (e) {
      if (available()) report(ui(e.message))
    }
  }
  function fileActions({ path, kind, version, revision }) {
    const disk = !embedded && !revision && view?.fileSourceKind === 'workspace' && !view.proposal
    const native = (command, copy) => () => act(async () => {
      if (live.current.source !== 'workspace') return
      await bridge.request(command, { sessionId: id, path, kind, ...(version && { version }) })
    }, copy)
    return [
      ['複製相對路徑', Copy, () => act(() => copyMenuText(path), true)],
      ...(disk ? [
        ['複製完整路徑', CopyPlus, native('workspace/copy-item', true)],
        ['在檔案總管中顯示', FolderOpen, native('workspace/show-item')],
        ...(kind === 'file' && actions.hasDocumentHandler(path)
          ? [['用預設程式開啟', ExternalLink, native('workspace/open-document')]] : []),
      ] : []),
      ['加入目前草稿', Paperclip, references.selectionDraft.disabled ? null : () => {
        if (available() && !live.current.references.selectionDraft.disabled)
          void live.current.references.attach({ kind, path })
      }, true],
    ]
  }
  const openExternal = !embedded && !offline ? url =>
    act(() => bridge.request('window/open-url', { sessionId: id, url })) : undefined
  const copyLink = url => act(() => copyMenuText(url), true)
  return {
    fileActions: !offline && id ? fileActions : undefined, openExternal, copyLink,
    proposal: view?.fileSourceKind === 'proposal' || !!view?.proposal,
    unavailable: () => { if (available()) setNotice({ owner, text: uiText('請選擇目前工作區內的檔案。') }) },
    feedback: notice?.owner === owner ? <span role="status" className="neo-action-notice">{notice.text}</span> : null,
  }
}

export function webActions({ url, openLink, openExternal, copyLink }) {
  return [
    openLink && ['在內建瀏覽器開啟', Monitor, () => openLink(url)],
    openExternal && ['在系統瀏覽器開啟', ExternalLink, () => openExternal(url)],
    copyLink && ['複製連結', Link2, () => copyLink(url)],
  ].filter(Boolean)
}

function targetOf(node, workspace) {
  return node.matches('a') ? documentLink(node.getAttribute('href'), workspace)
    : inlineFile(node.textContent, workspace)
}

// Keep link decoration outside Markdown text. Recycled timeline rows and
// earlier history pages are checked against their own committed message IDs.
export function useAnswerLinks(container, rows, openFile, documents) {
  const [menu, setMenu] = useState(null)
  const { workspace, fileActions, openLink, openExternal, copyLink } = documents ?? {}
  const eligible = useMemo(() => new Set(rows.filter(row =>
    row.kind === 'message' && row.role === 'assistant' && !row.transient).map(row => row.id)), [rows])
  const selector = '.timeline-assistant a[href], .timeline-assistant code'
  const rowOf = node => node.closest('[data-row-id]')?.dataset.rowId
  const allowed = node => !node.closest('button,pre,summary,.message-actions') &&
    node.closest('.neo-timeline-area') === container.current && eligible.has(rowOf(node))
  useLayoutEffect(() => {
    const root = container.current
    if (!root || !documents || !openFile) return
    const decorate = node => {
      if (!allowed(node) || (node.matches('code') && node.closest('a'))) return
      const target = targetOf(node, workspace)
      if (!target) return
      if (target.path) {
        node.title = documents.proposal ? uiText('Git 提案') + ' · ' + target.path : displayPath(workspace, target.path)
        node.dataset.workspaceLink = 'file'
        if (node.matches('code')) {
          node.setAttribute('role', 'link')
          node.tabIndex = 0
        }
      } else node.title = target.url
    }
    const scan = node => {
      if (node.nodeType !== 1) return
      if (node.matches(selector)) decorate(node)
      for (const link of node.querySelectorAll(selector)) decorate(link)
    }
    scan(root)
    const watch = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) scan(node)
    })
    watch.observe(root, { childList: true, subtree: true })
    return () => watch.disconnect()
  }, [container, workspace, eligible, Boolean(documents), documents?.proposal, !!openFile])

  function onLink(event) {
    if (event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229) return
    const node = event.target.closest?.('a[href], code[data-workspace-link]')
    if (!node || !node.closest('.timeline-assistant') || !allowed(node)) return
    const context = event.type === 'contextmenu' || isMenuKey(event)
    if (event.type === 'keydown' && !context && (event.key !== 'Enter' || node.tagName !== 'CODE' || event.repeat)) return
    if (!context && (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.button > 1)) return
    const target = targetOf(node, workspace)
    if (!target) {
      const href = node.getAttribute('href')
      if (!context && documents?.unavailable && /^(?:\/|[a-z]:[\\/]|\.\.\/)/i.test(href)) {
        event.preventDefault()
        documents.unavailable()
      }
      return
    }
    const { path, location, url } = target
    const open = url ? openLink && (() => openLink(url)) : openFile && (() => openFile(path, location))
    if (!open && !(url && copyLink)) return
    event.preventDefault()
    event.stopPropagation()
    if (!context && open) return open()
    const items = url ? webActions({ url, openLink, openExternal, copyLink }) : [
      ['開啟檔案', FolderOpen, open], ...(fileActions?.({ path, kind: 'file' }) ?? []),
    ]
    if (!items.length) return
    const id = rowOf(node), original = node.getAttribute('href') ?? node.textContent
    setMenu({
      anchor: node, label: uiText(url ? '連結操作' : '檔案操作'), items,
      point: (event.clientX || event.clientY) ? { x: event.clientX, y: event.clientY } : null,
      valid: () => rowOf(node) === id && (node.getAttribute('href') ?? node.textContent) === original && allowed(node),
    })
  }

  return { onLink, linkMenu: menu && <RowMenu menu={menu} dismiss={() => setMenu(null)} /> }
}
