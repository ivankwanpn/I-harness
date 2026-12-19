import React from 'react'
import { PtcModeControl } from './PtcModeControl.jsx'

// These options apply to this chat only. An unrelated settings target
// must never change an active session or route session RPCs through a folder.
export function SessionToolSettings({ bridge, view }) {
  return (
    <div className="neo-pref-group neo-session-tools">
      <div className="neo-pref-subhead">
        <h4>目前會話</h4>
      </div>
      {view?.sessionId ? (
        <div className="neo-pref-card" key={JSON.stringify([view.sessionId, view.birth])}>
          <PtcModeControl bridge={bridge} sessionId={view.sessionId} view={view} />
        </div>
      ) : (
        <p className="neo-pref-empty">在此工作區開啟對話後，即可設定 PTC。</p>
      )}
    </div>
  )
}
