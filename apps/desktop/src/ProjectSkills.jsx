import React, { useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronLeft } from 'lucide-react'

export function ProjectSkills({ bridge, sessionId }) {
  const [scope, setScope] = useState('.'),
    [query, search] = useState({ directory: '.' })
  const [catalog, setCatalog] = useState(null),
    [opened, setOpened] = useState(null)
  const [pending, setPending] = useState(false),
    [error, setError] = useState('')
  const sequence = useRef(0)
  useEffect(() => {
    const current = ++sequence.current
    setPending(true)
    setError('')
    setOpened(null)
    setCatalog(null)
    void bridge
      .request('skills/list', { sessionId, directory: query.directory })
      .then(
        (value) => {
          if (sequence.current === current) setCatalog(value)
        },
        (e) => {
          if (sequence.current === current) setError(e.message)
        },
      )
      .finally(() => {
        if (sequence.current === current) setPending(false)
      })
    return () => {
      sequence.current++
    }
  }, [bridge, sessionId, query])
  async function open(id) {
    const current = ++sequence.current
    setPending(true)
    setError('')
    try {
      const skill = await bridge.request('skills/open', { sessionId, id })
      if (sequence.current === current) setOpened(skill)
    } catch (e) {
      if (sequence.current === current) setError(e.message)
    } finally {
      if (sequence.current === current) setPending(false)
    }
  }
  return (
    <div className="neo-side-content neo-skills">
      {opened ? (
        <>
          <button type="button" onClick={() => setOpened(null)}>
            <ChevronLeft size={15} />
            技能清單
          </button>
          <h3>{opened.name}</h3>
          <small>{opened.provenance.path}</small>
          <pre className="neo-skill-body">{opened.body}</pre>
        </>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              search({ directory: scope.trim() || '.' })
            }}
          >
            <label>
              專案相對目錄
              <input value={scope} onChange={(e) => setScope(e.target.value)} aria-label="技能目錄範圍" />
            </label>
            <button type="submit">讀取技能</button>
          </form>
          {pending && <p role="status">正在讀取…</p>}
          {error && <p role="alert">{error}</p>}
          {catalog && (
            <>
              {catalog.source.kind === 'proposal' && (
                <small title={catalog.source.revision}>Git 提案 {catalog.source.revision.slice(0, 10)}</small>
              )}
              {!catalog.skills.length && <p>這個目錄沒有可用的專案技能。</p>}
              <ul>
                {catalog.skills.map((skill) => (
                  <li key={skill.id}>
                    <button type="button" onClick={() => open(skill.id)} disabled={pending}>
                      <BookOpen size={15} />
                      {skill.name}
                    </button>
                    <p>{skill.description}</p>
                    <small>
                      {skill.provenance.path}
                      {skill.manualOnly ? ' · 僅手動開啟' : ''}
                    </small>
                  </li>
                ))}
              </ul>
              {catalog.diagnostics.map((d, i) => (
                <p key={i} role="status">
                  {d.path} · {d.code}
                </p>
              ))}
            </>
          )}
        </>
      )}
    </div>
  )
}
