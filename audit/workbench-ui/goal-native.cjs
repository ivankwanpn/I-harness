const { app } = require('electron')
const fs = require('node:fs/promises'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url')
const folder = process.env.IH_NEO_QA_FOLDER,
  source = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE
const wait = async (fn, ms, label) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 55))
  }
  throw Error(label)
}
;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  const gate = Promise.withResolvers(),
    packets = []
  let evidence, sourceQuote, fullRead
  const report = (args) => ({ tool: 'report_goal_round', id: 'goal-report', args })
  const peer = await startLocalModels({
    usage: () => ({
      prompt_tokens: 250,
      prompt_tokens_details: { cached_tokens: 180 },
      completion_tokens: 12,
      total_tokens: 262,
    }),
    async handleTool({ body, offered, result }) {
      const text = body.messages.findLast((m) => m.role === 'user')?.content ?? '',
        round = Number(/generated goal round (\d+)/.exec(text)?.[1]) || null
      const verify = body.messages.some(
        (m) => m.role === 'system' && m.content.includes('independently check progress'),
      )
      packets.push({
        round,
        verify,
        tool: result?.id ?? null,
        hasGoalTool: offered.includes('report_goal_round'),
      })
      if (verify) {
        const input = JSON.parse(text)
        evidence = input.evidence.find(
          (e) => e.coverage?.kind === 'exact-bytes' && e.usable && e.summary.endsWith(sourceQuote.quote),
        )
        if (!evidence) throw Error('No host evidence in goal verification')
        return {
          text: JSON.stringify({
            status: 'complete',
            reason: '已由工作區檔案及實際回覆核對。',
            evidence: [sourceQuote.id, evidence.id, 'answer'],
          }),
        }
      }
      if (!round) return { text: '你的插話已經收到。' }
      if (result?.id === 'goal-report')
        return { text: round === 1 ? '已經讀到工作區的月結文件。' : '已核對 README，這個專案使用月結帳本。' }
      if (round === 1 && !result) {
        await gate.promise
        return { tool: 'read_file', id: 'source', args: { path: 'README.md' } }
      }
      if (round === 1) {
        const raw = JSON.parse(result.content)
        fullRead = raw.content
        sourceQuote = { id: raw.modelContext?.goalEvidence?.id, quote: raw.content.split(/\r?\n/)[1] }
        if (!sourceQuote.id || !sourceQuote.quote || fullRead === sourceQuote.quote)
          throw Error('Missing specific source on the multiline read')
        return report({
          status: 'continue',
          reason: '已實際讀取帳本文件。',
          nextAction: '交付月結說明並引用來源。',
        })
      }
      return report({
        status: 'complete',
        reason: '回覆與先前讀取的檔案可以逐項核對。',
        citations: [sourceQuote],
        evidence: [sourceQuote.id, 'answer'],
      })
    },
  })
  const config = process.env.IH_CONFIG_DIR
  await fs.mkdir(config, { recursive: true })
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            displayName: '本機目標驗收',
            protocol: 'openai-completions',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_GOAL',
            models: [{ id: 'book', contextWindow: 32000 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
  )
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_GOAL: 'fixture' } }))
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          rpc = (k, p = {}) =>
            ui(
              'window.neo.request(' +
                JSON.stringify(k) +
                ',' +
                JSON.stringify({ sessionId: 'goal-ui', ...p }) +
                ')',
            )
        const el = (sel, t) =>
          '([...document.querySelectorAll(' +
          JSON.stringify(sel) +
          ')].find(b=>b.textContent.trim()===' +
          JSON.stringify(t) +
          '&&!b.disabled))'
        const tap = async (x) => {
          await wait(() => ui('!!(' + x + ')'), 10000, 'Missing ' + x)
          await ui('(' + x + ').click()')
        }
        const set = async (sel, t) => {
          await ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(sel) +
              ');e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,' +
              JSON.stringify(t) +
              ');e.setSelectionRange(e.value.length,e.value.length);e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
          )
        }
        const cap = async (name) => {
          await ui('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
          await new Promise((r) => setTimeout(r, 110))
          await fs.writeFile(path.join(folder, name + '.png'), (await win.webContents.capturePage()).toPNG())
        }
        const panel = async () => {
          await tap('document.querySelector(\'[aria-label="工作台工具"]\')')
          await tap(el('.neo-tools-menu [role=menuitem]', '會話目標'))
          await wait(() => ui("!!document.querySelector('.neo-goal-panel')"), 8000, 'goal panel')
        }
        try {
          await wait(
            () => ui("!!document.querySelector('.composer-input:not(:disabled)')"),
            20000,
            'composer',
          )
          // Only this isolated fixture starts with a previously saved, paused
          // goal. Opening or editing it must neither change its cap nor run it.
          const previous = await rpc('goal/edit', { command: {
            type: 'create', expected: null, objective: '讀取月結帳本說明，以可核對的來源回報。',
            budgetTokens: 50000, actor: 'user', commandId: 'earlier-goal',
          } })
          await rpc('goal/edit', { command: {
            type: 'pause', expected: previous.ref, actor: 'user', commandId: 'earlier-pause',
          } })
          const action = (label) => 'document.querySelector(' +
            JSON.stringify('.neo-goal-strip button[aria-label="' + label + '"]:enabled') + ')'
          const hide = () => tap("document.querySelector('[aria-label=收合右側欄]')")
          await wait(() => ui("document.querySelector('.neo-goal-overview strong')?.textContent==='已暫停的目標'"),6000,'pause bar')
          if (packets.length) throw Error('Opening a paused goal caused model dispatch')
          await cap('goal-paused')
          await tap(action('移除目標'))
          await tap(el('.neo-goal-confirm button','取消'))
          await tap(action('修改目標'))
          await wait(() => ui("document.querySelector('.neo-goal-panel textarea')?.value.includes('月結帳本')"),6000,'edit loaded')
          if (await ui("!!document.querySelector('.neo-goal-panel input,.neo-goal-panel select')"))
            throw Error('Unexpected budget or verification route editor')
          await set('.neo-goal-panel textarea', '讀取月結帳本說明，以可核對的來源回報。請附上引文。')
          await tap(el('.neo-goal-panel button','儲存修改'))
          await wait(() => ui("document.querySelector('.neo-goal-overview span')?.textContent.endsWith('請附上引文。')"),6000,'edited bar')
          const edited = await rpc('goal/read')
          if (packets.length || edited.status !== 'paused' || edited.budgetTokens !== previous.budgetTokens)
            throw Error('Editing a paused goal changed its limit or started work')
          await hide()
          await tap(action('恢復持續工作'))
          await wait(() => packets.some((p) => p.round === 1), 10000, 'first goal model request')
          await wait(() => ui("!!document.querySelector('.neo-goal-strip [aria-label=暫停持續工作]')"), 5000, 'running control')
          if (await ui("!!document.querySelector('.neo-goal-strip time')")) throw Error('Unexpected elapsed clock')
          await cap('goal-dock')
          const gap = await ui(`document.querySelector('.session-composer .composer-surface').getBoundingClientRect().top -
            document.querySelector('.neo-dock > .neo-goal-dock').getBoundingClientRect().bottom`)
          if (!(gap >= 6 && gap <= 12)) throw Error('Unexpected goal to composer spacing ' + gap)
          await fs.writeFile(path.join(folder, 'goal-spacing.json'), JSON.stringify({ gap }))
          if (await ui("!!document.querySelector('button.neo-goal-overview')")) throw Error('Goal title handles clicks')
          await panel()
          await cap('goal-running')
          await set('.composer-input', '先回答這一筆人工訊息。')
          await tap('document.querySelector(\'[aria-label="加入下一回合佇列"]:not(:disabled)\')')
          await wait(
            () => ui("document.querySelector('.composer-input').value===''"),
            7000,
            'human admission receipt',
          )
          gate.resolve()
          const completed = await wait(
            () =>
              rpc('goal-run/read').then((r) => {
                if (r?.phase === 'blocked') throw Error(r.code + ' ' + r.reason)
                return r?.phase === 'complete' && !r.owned ? r : null
              }),
            30000,
            'goal not completed',
          )
          const g = await rpc('goal/read'),
            human = packets.findIndex((p) => !p.verify && !p.round),
            second = packets.findIndex((p) => p.round === 2)
          if (
            human < 0 ||
            human >= second ||
            packets[human].hasGoalTool ||
            packets.filter((p) => p.verify).length !== 1
          )
            throw Error('Priority or verification failure')
          if (g.usedTokens !== (packets.length - 1) * 262)
            throw Error('Goal cost included unrelated input or lost an attempt')
          await wait(
            () => ui("document.querySelector('.neo-goal-panel')?.textContent.includes('查看完成依據')"),
            10000,
            'completion proof UI',
          )
          await tap(el('.neo-goal-panel summary', '查看完成依據'))
          await cap('goal-complete')
          const related = '.neo-proof-related'
          await wait(
            () => ui('!!document.querySelector(' + JSON.stringify(related) + ')'),
            8000,
            'No supporting whole read',
          )
          if (await ui('document.querySelector(' + JSON.stringify(related) + ').open'))
            throw Error('Whole read obscures precise citation')
          await tap(el('.neo-proof-related summary', '同一筆工具紀錄的其他依據'))
          await tap(el('.neo-goal-proof button', '查看整次讀取'))
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-recorded-file pre')?.textContent === " +
                  JSON.stringify(fullRead),
              ),
            8000,
            'Wrong full receipt opened',
          )
          await tap(
            "document.querySelector('[role=tab][data-tool-tab=goal]') || [...document.querySelectorAll('[role=tab]')].find(t=>t.textContent.includes('會話目標'))",
          )
          await wait(
            () => ui("!!document.querySelector('.neo-goal-proof')"),
            8000,
            'Goal proof did not reopen',
          )
          if (!(await ui("document.querySelector('.neo-goal-proof').open")))
            await tap(el('.neo-goal-panel summary', '查看完成依據'))
          await tap(el('.neo-goal-proof button', '定位這段引文'))
          const originalText = await wait(
            () =>
              ui(
                'document.querySelector(\'.neo-recorded-file[data-source-state="excerpt"] pre\')?.textContent',
              ),
            10000,
            'Missing originally cited quote',
          )
          if (originalText !== sourceQuote.quote)
            throw Error('Focused source differs from the model evidence')
          await cap('goal-source')
          const before = packets.length
          win.webContents.reload()
          await wait(
            () => ui("!!document.querySelector('.composer-input:not(:disabled)')"),
            16000,
            'restored composer',
          )
          const original = await rpc('goal-run/read'),
            view = await rpc('open')
          await wait(
            () =>
              ui(
                'document.querySelector(\'.neo-recorded-file[data-source-state="excerpt"] pre\')?.textContent=== ' +
                  JSON.stringify(sourceQuote.quote),
              ),
            10000,
            'Source position did not survive reload',
          )
          if (packets.length !== before || original.phase !== 'complete')
            throw Error('Passive reopen dispatched work')
          const originCount = view.events.filter(
            (r) => r.fact.type === 'input/admitted' && r.origin?.kind === 'goal',
          ).length
          if (originCount !== 2) throw Error('Missing originally verified input provenance')
          await panel()
          await wait(() => ui("!!document.querySelector('.neo-goal-proof')"), 6000, 'completion proof restored')
          if (await ui("!!document.querySelector('.neo-goal-overview')")) throw Error('Completed goal still docked')
          await tap(el('.neo-goal-panel button', '移除目標'))
          await tap(el('.neo-goal-confirm button','移除'))
          await wait(() => ui("!document.querySelector('.neo-goal-proof,.neo-goal-confirm')"),6000,'goal removed')
          if (await rpc('goal/read') || packets.length !== before) throw Error('Clear left active goal or sent a request')
          await fs.writeFile(
            path.join(folder, 'verified.json'),
            JSON.stringify(
              {
                build: await ui("window.neo.request('bootstrap').then(b=>b.build)"),
                rounds: completed.round,
                proofActor: g.completion.actor,
                wire: packets,
                normalInputBeforeSecondRound: human < second,
                usage: completed.usage,
                passiveReopen: true,
                preservedExistingLimit: true,
                completedStripHidden: true,
                originCount,
                openedExactSource: true,
                distinctFullRead: true,
                extraEvidenceLookupCalls: packets.filter((p) => p.tool === 'evidence').length,
                sourceRestored: true,
              },
              null,
              2,
            ),
          )
        } catch (e) {
          await fs.writeFile(
            path.join(folder, 'error.txt'),
            String(e.stack) + '\n' + (await ui('document.body.innerText.slice(-2500)').catch(() => '')),
          )
        } finally {
          gate.resolve()
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
})().catch(async (e) => {
  await fs.writeFile(path.join(folder, 'error.txt'), String(e.stack))
  app.quit()
})
