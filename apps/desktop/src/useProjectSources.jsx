import { useEffect, useState } from 'react'

// The session snapshot bounds access. A catalog edit can only narrow the
// folders we display. Never infer access from the sidebar's project list.
export function useProjectSources(bridge, view) {
  const [sources, setSources] = useState([])
  const [loading, setLoading] = useState(true)
  const [issue, setIssue] = useState('')
  const [generation, refresh] = useState(0)
  useEffect(() => {
    let active = true
    let request = 0
    const update = async () => {
      const n = ++request
      setLoading(true)
      try {
        const roots = await bridge.request('project/sources', { sessionId: view.sessionId })
        if (!active || request !== n) return
        setIssue('')
        setSources(roots)
        setLoading(false)
      } catch (error) {
        if (active && n === request) {
          setIssue(error.message)
          setSources([])
          setLoading(false)
        }
      }
    }
    const off = bridge.onEvent((event) => {
      if (event.type === 'navigation/changed') void update()
    })
    void update()
    return () => {
      active = false
      off()
    }
  }, [bridge, view.sessionId, view.birth, generation])
  return { sources, issue, loading, retry: () => refresh((n) => n + 1) }
}
