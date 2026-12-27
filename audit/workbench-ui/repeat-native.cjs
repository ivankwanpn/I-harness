const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url')
const dir = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'repeat-ui'
const wait = async (fn, name, ms = 14000) => {
  const end = Date.now() + ms
  do {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 60))
  } while (Date.now() < end)
  throw Error(name)
}
;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  let manual = 0,
    automatic = 0,
    summary = 0
  let workspaceRequests = 0
  const workspaceNotices = []
  const noticeIssued = [],
    goalNotices = []
  const peer = await startLocalModels({
    usage: () => ({
      prompt_tokens: 120,
      prompt_tokens_details: { cached_tokens: 80 },
      completion_tokens: 9,
      total_tokens: 129,
    }),
    handleTool(p) {
      const user = p.body.messages.findLast((m) => m.role === 'user')?.content ?? '',
        isGoal = user.includes('I-Harness generated goal round'),
        raw = p.result?.content ? JSON.parse(p.result.content) : null,
        n = raw?.modelContext?.toolNotice
      if (/^Goal round \d+\b/.test(user)) {
        if (n) workspaceNotices.push(n.count)
        if (++workspaceRequests > 5) throw Error('Extra workspace Goal request after five identical reads')
        return { tool: 'read_file', id: 'workspace_read_' + workspaceRequests, args: { path: 'README.md' } }
      }
      if (user.includes('還能繼續') && !isGoal) {
        summary++
        return { text: '可以，原先的重複回合已停止。' }
      }
      if (isGoal) {
        if (n) goalNotices.push({ count: n.count, sourceAlsoPresent: !!raw?.modelContext?.goalEvidence?.id })
        if (++automatic > 5) throw Error('An unconfirmed sixth goal call reached the model')
        return { tool: 'read_file', id: 'goal_read_' + automatic, args: { path: 'README.md' } }
      }
      manual++
      if (n) {
        noticeIssued.push(n.count)
        return { text: '前次的讀檔收據已經足夠，我會沿用它。' }
      }
      if (manual > 4) throw Error('Advisory did not reach model')
      return { tool: 'read_file', id: 'public_read_' + manual, args: { path: 'README.md' } }
    },
  })
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            protocol: 'openai-completions',
            displayName: '本機重複呼叫驗收',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_REPEAT',
            models: [{ id: 'book', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
  )
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_REPEAT: 'synthetic' } }))
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          rpc = (k, p = {}) =>
            ui(
              'window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify({ sessionId: id, ...p }) + ')',
            )
        const tap = async (sel, t) => {
          const e = t
            ? '[...document.querySelectorAll(' +
              JSON.stringify(sel) +
              ')].find(x=>x.textContent.trim()===' +
              JSON.stringify(t) +
              '&&!x.disabled)'
            : 'document.querySelector(' + JSON.stringify(sel) + ')'
          await wait(() => ui('!!(' + e + ')'), 'Missing ' + sel)
          await ui('(' + e + ').click()')
        }
        const fill = (sel, text) =>
          ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(sel) +
              ');e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,' +
              JSON.stringify(text) +
              ');e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
          )
        const ph = async (name) => {
          await ui('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
          await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
        }
        try {
          await wait(
            () => ui("!!document.querySelector('.composer-input:not(:disabled)')"),
            'No composer',
            22000,
          )
          await fill('.composer-input', '核對月結帳本，觀察原來的讀取結果。')
          await tap('[aria-label="送出訊息"]:not(:disabled)')
          await wait(
            () => ui("document.body.innerText.includes('前次的讀檔收據已經足夠')"),
            'No first answer',
          )
          if (manual !== 4 || noticeIssued.join(',') !== '3') throw Error('Incorrect original advisory')
          if (!(await ui("document.body.innerText.includes('連續 3 次取得相同工具結果')")))
            await tap('.work-stage-heading[aria-expanded="false"]')
          await wait(
            () => ui("document.body.innerText.includes('連續 3 次取得相同工具結果')"),
            'Advisory missing from its original work activity',
          )
          await ph('repeat-advisory')
          // Preserve the existing source/notice checks on the legacy runner.
          await rpc('goal/edit', { command: {
            type: 'create', actor: 'user', expected: null, commandId: 'legacy-repeat',
            objective: '核對帳本變更與可驗證的來源。',
          } })
          await wait(() => ui("!!document.querySelector('.neo-goal-strip [aria-label=清除目標]')"), 'Earlier Goal')
          await tap('[aria-label="工作台工具"]')
          await tap('.neo-tools-menu [role=menuitem]', '會話目標')
          await wait(() => ui("document.querySelector('.neo-goal-details')?.textContent.includes('核對帳本變更')"),
            'Earlier Goal details')
          await tap('.neo-goal-details [aria-label=關閉]')
          if (automatic || workspaceRequests) throw Error('Viewing the earlier Goal started a request')
          await tap('.neo-goal-strip [aria-label=繼續目標]:enabled')
          const result = await wait(
            () => rpc('goal-run/read').then((r) => (r?.phase === 'blocked' && !r.owned ? r : null)),
            'Goal did not stop',
          )
          if (
            result.code !== 'TOOL_REPEAT_NO_PROGRESS' ||
            result.round !== 1 ||
            result.usage.attempts !== 5 ||
            result.usage.knownTokens !== 645 ||
            automatic !== 5
          )
            throw Error('Goal stop or exact metering mismatch')
          if (goalNotices.length !== 1 || goalNotices[0].count !== 3 || !goalNotices[0].sourceAlsoPresent)
            throw Error('Other tool metadata was lost')
          await tap('[aria-label="工作台工具"]')
          await tap('.neo-tools-menu [role=menuitem]', '會話目標')
          await wait(
            () => ui("document.querySelector('.neo-goal-details .neo-goal-v3-reason')?.textContent.includes('同一批唯讀工具連續五次')"),
            'No operator explanation',
          )
          await wait(() => ui("!!document.querySelector('.neo-goal-strip [aria-label=恢復目標]:enabled')"),
            'No recovery control for a blocked legacy Goal')
          await ph('repeat-goal')
          const calls = peer.calls.length
          win.webContents.reload()
          await wait(() => ui("!!document.querySelector('.composer-input:not(:disabled)')"), 'Cold composer')
          const view = await rpc('open'),
            run = await rpc('goal-run/read')
          const marks = view.events.filter((r) => r.repeat).map((r) => [r.repeat.count, r.repeat.level])
          if (
            JSON.stringify(marks) !==
            JSON.stringify([
              [3, 'remind'],
              [3, 'remind'],
              [5, 'pause'],
            ])
          )
            throw Error('Wrong cold source marks ' + JSON.stringify(marks))
          if (peer.calls.length !== calls || run.usage.knownTokens !== 645)
            throw Error('Cold view dispatched more work')
          await fill('.composer-input', '還能繼續普通對話嗎？')
          await tap('[aria-label="送出訊息"]:not(:disabled)')
          await wait(
            () => ui("document.body.innerText.includes('可以，原先的重複回合已停止')"),
            'No ordinary reply',
          )
          if (summary !== 1 || (await rpc('goal-run/read')).usage.knownTokens !== 645)
            throw Error('Human message changed goal spend')
          // Exercise the current workspace entry as well. It must get the
          // same stop policy without inheriting the old Goal or its usage.
          await tap('button.neo-create-thread')
          const current = await wait(() => ui(`(() => {
            const next = document.querySelector('button[data-session-id][aria-current="page"]')?.dataset.sessionId
            return next && next !== 'repeat-ui' && document.querySelector('.neo-empty-chat textarea.composer-input') && next
          })()`), 'Fresh workspace chat')
          await tap('[aria-label="工作台工具"]')
          await tap('.neo-tools-menu [role=menuitem]', '會話目標')
          await wait(() => ui("document.querySelector('.composer-input')?.value==='/goal '"), 'Workspace Goal shortcut')
          await fill('.composer-input', '/goal 核對帳本變更與可驗證的來源。')
          await tap('[data-action="composer-primary"][aria-label="建立並開始"]:enabled')
          const stopped = await wait(() => rpc('goal-v3/read', { sessionId: current })
            .then(v => v.goal?.roundsClosed && v.activation === 'disarmed' && v.goal), 'Repeated Goal did not stop')
          const saved = await rpc('open', { sessionId: current })
          const tagged = saved.events.filter(r => r.repeat).map(r => [r.repeat.count, r.repeat.level])
          const end = saved.events.at(-1).fact
          if (workspaceRequests !== 5 || workspaceNotices.join(',') !== '3' || stopped.usedTokens !== 645 ||
              stopped.roundsStarted !== 1 || stopped.roundsClosed !== 1 || stopped.openRound !== null ||
              end.type !== 'turn/failed' || end.component !== 'session' || end.code !== 'TOOL_REPEAT_NO_PROGRESS' ||
              JSON.stringify(tagged) !== JSON.stringify([[3, 'remind'], [5, 'pause']]))
            throw Error('Workspace Goal did not preserve the original repeat guard')
          await wait(() => ui("document.body.innerText.includes('本回合因連續相同的唯讀結果停止')"),
            'Missing workspace stop reason')
          await ph('repeat-workspace')
          await fs.writeFile(
            path.join(dir, 'verified.json'),
            JSON.stringify(
              {
                build: await rpc('bootstrap').then((b) => b.build),
                ordinaryModelCalls: manual,
                goalCalls: automatic,
                ordinaryAfterStop: summary,
                workspace: { requests: workspaceRequests, tokens: stopped.usedTokens, code: end.code, marks: tagged },
                goalTokens: run.usage.knownTokens,
                goalRound: run.round,
                code: run.code,
                marks,
                visibleInOriginalActivity: true,
                originalSourceAndNotice: goalNotices[0].sourceAlsoPresent,
                reloadCausedNoCalls: true,
              },
              null,
              2,
            ),
          )
        } catch (e) {
          await fs.writeFile(
            path.join(dir, 'error.txt'),
            String(e.stack) + '\n' + (await ui('document.body.innerText.slice(-2500)').catch(() => '')),
          )
        } finally {
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(async (e) => {
  await fs.writeFile(path.join(dir, 'error.txt'), String(e.stack))
  app.quit()
})
