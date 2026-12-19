import React from 'react'
import { ArrowUpRight, Cable, Folder, FolderOpen, Pin, Plus } from 'lucide-react'
import { projectRows } from './project-rows.mjs'

export function WorkspaceStart({ navigation, create, connect, issue }) {
  const projects = projectRows(navigation.state, navigation.tree)
    .filter((p) => p.primary)
    .slice(0, 4)
  const error = navigation.openError || navigation.error || issue
  return (
    <section className="neo-workspace-start" aria-labelledby="workspace-start-title">
      <h1 id="workspace-start-title">選擇工作區</h1>
      <p>開啟本機資料夾，從現有程式碼開始對話。</p>
      <div className="neo-start-actions">
        <button type="button" disabled={navigation.opening} onClick={() => navigation.open()}>
          <FolderOpen size={16} />
          {navigation.opening ? '正在開啟…' : '開啟工作區'}
        </button>
        <button type="button" onClick={create} disabled={navigation.opening}>
          <Plus size={16} />
          建立專案
        </button>
        <button type="button" onClick={connect} disabled={navigation.opening}>
          <Cable size={16} />
          供應商與模型
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {projects.length > 0 && (
        <div className="neo-start-projects">
          <h2>最近專案</h2>
          {projects.map(({ id, name, primary, pinned }) => (
            <button
              key={id}
              type="button"
              title={primary.path}
              disabled={navigation.opening}
              onClick={() => navigation.open(primary)}
            >
              {pinned ? <Pin size={15} /> : <Folder size={15} />}
              <strong>{name}</strong>
              <span dir="auto">{primary.path}</span>
              <ArrowUpRight size={15} />
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
