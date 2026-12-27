const { app, screen } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  http = require('node:http')
const folder = process.env.IH_NEO_QA_FOLDER,
  source = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE
const wait = async (fn, ms, name) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 50))
  }
  throw Error('Waiting for ' + name)
}
const questions = {
  questions: [
    {
      id: 'loc',
      label: '說明放在哪裡',
      question: '這份對帳說明，你希望放在哪裡？',
      options: [
        { id: 'readme', label: '專案首頁', description: '放在 README，大家進來就看得到。' },
        { id: 'docs', label: '文件目錄', description: '獨立成一頁，首頁保留連結。' },
      ],
    },
  ],
}
const gate = Promise.withResolvers(),
  holdChanges = Promise.withResolvers(),
  requests = [],
  answered = []
let proposalHead
const server = http.createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const b of req) chunks.push(b)
    const body = JSON.parse(Buffer.concat(chunks).toString()),
      last = body.messages.at(-1),
      prompt = body.messages.findLast((m) => m.role === 'user')?.content ?? ''
    const wholeList = body.tools?.some((tool) => tool.function?.name === 'todo_write')
    const tasks = ['確認四月結帳日', '核對 README 與對帳說明', '比對月結報表', '整理異常項目', '回報檢查結果']
    requests.push({ model: body.model, prompt, tools: body.tools?.length ?? 0 })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (v) => res.write('data: ' + JSON.stringify(v) + '\n\n'),
      emit = (delta, finish_reason = null) => send({ choices: [{ index: 0, delta, finish_reason }] })
    // Real proposal tools publish commits into the isolated native test repository.
    if(body.messages.some(m=>m.role==='system'&&m.content.includes('Name the task in the language'))){
      if(prompt!==JSON.stringify(['先確認說明的位置。'])||body.messages.length!==2||body.tools?.length)throw Error('Unexpected title request')
      emit({content:JSON.stringify({title:'月結文件的位置'})})
    }else if (prompt.includes('整理四月結帳檔案') || prompt.includes('建立月份索引')) {
      const group = prompt.includes('整理四月結帳檔案')
      if (last.role !== 'tool' || last.tool_call_id === 'ledger-patch') {
        const patch = group && last.role !== 'tool'
        const revision = last.role === 'tool' ? JSON.parse(last.content).revision : proposalHead
        const args = patch
          ? {
              revision,
              input: [
                '*** Begin Patch',
                '*** Add File: docs/ledger.md',
                '+# 月結說明',
                '+四月在三十日結帳。',
                '*** Add File: src/ledger.mjs',
                '+export const closeDay = 30',
                '*** Add File: src/report.mjs',
                '+export const currency = "HKD"',
                '*** End Patch',
              ].join('\n'),
            }
          : {
              revision,
              path: group ? 'test/ledger.test.mjs' : 'months.md',
              content: group
                ? 'import { closeDay } from "../src/ledger.mjs"\nif (closeDay !== 30) throw Error("Unbalanced")\n'
                : '# 月份索引\n',
            }
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: patch ? 'ledger-patch' : 'ledger-file',
              type: 'function',
              function: { name: patch ? 'apply_patch' : 'create_file', arguments: JSON.stringify(args) },
            },
          ],
        })
        emit({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      if (group) await holdChanges.promise
      emit({
        content: group ? '已寫好四月結帳說明、結帳日和報表幣別，並加入結帳日的檢查。' : '已建立月份索引。',
      })
    } else if (prompt.includes('審閱四月結帳規則')) {
      emit({ content: '四月於 30 日結帳。' })
    } else if (prompt.includes('確認清單全部完成')) {
      if (last.role !== 'tool' || last.tool_call_id === 'find-finish') {
        const discover = !wholeList && last.role !== 'tool'
        const args = wholeList
          ? { todos: tasks.map((content) => ({ content, status: 'completed' })) }
          : discover
            ? { names: ['update_todos'] }
            : {
                revision: 1,
                changes: [2, 3, 4].map((i) => ({ type: 'edit', id: 'item-' + i, status: 'completed' })),
              }
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: discover ? 'find-finish' : 'finish-list',
              type: 'function',
              function: {
                name: wholeList ? 'todo_write' : discover ? 'tool_search' : 'update_todos',
                arguments: JSON.stringify(args),
              },
            },
          ],
        })
        emit({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      emit({ content: '五項工作已完成。' })
    } else if (prompt.includes('公開進度摘要')) {
      if (last.role === 'tool' && last.tool_call_id === 'update') {
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'read-source',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) },
            },
          ],
        })
        emit({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      if (last.role !== 'tool' || last.tool_call_id === 'find-todos') {
        const pick = !wholeList && last.role !== 'tool'
        const todos = tasks.map((content, i) => ({
          content,
          status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
        }))
        const args = wholeList
          ? { todos }
          : pick
            ? { names: ['update_todos'] }
            : { revision: 0, changes: todos.map((item, i) => ({ type: 'add', id: 'item-' + i, ...item })) }
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: pick ? 'find-todos' : 'update',
              type: 'function',
              function: {
                name: wholeList ? 'todo_write' : pick ? 'tool_search' : 'update_todos',
                arguments: JSON.stringify(args),
              },
            },
          ],
        })
        emit({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      emit({ reasoning_content: '已收到對帳需求。\n\n' })
      emit({ reasoning_content: '正在核對本月的結算日期。\n' })
      await gate.promise
      emit({ content: '核對完成。' })
    } else if (prompt.includes('核准卡') && last.role !== 'tool') {
      emit({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'read-note',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) },
          },
        ],
      })
      emit({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
      return
    } else if (last.role !== 'tool') {
      emit({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'discover',
            type: 'function',
            function: {
              name: 'tool_search',
              arguments: JSON.stringify({
                names: [prompt.includes('核准卡') ? 'start_readonly_review' : 'ask_user_questions'],
              }),
            },
          },
        ],
      })
      emit({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
      return
    } else if (last.tool_call_id === 'discover') {
      const name = prompt.includes('核准卡') ? 'start_readonly_review' : 'ask_user_questions'
      if (!JSON.parse(last.content).items.some((i) => i.name === name)) {
        emit({ content: '工具未開放。' })
      } else {
        const args =
          name === 'ask_user_questions'
            ? questions
            : {
                selection: { profile: 'ledger', model: 'fixture' },
                brief: '核對 README 的結算說明。',
                files: ['README.md'],
              }
        emit({
          role: 'assistant',
          tool_calls: [
            { index: 0, id: 'choose', type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        })
        emit({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
    } else {
      answered.push(last.content)
      // Keep the same real transcript scrollable at full desktop height.
      const details = prompt.includes('核准卡')
        ? Array.from({ length: 48 }, (_, i) => '對帳項目 ' + (i + 1) + '，核對月結報表的金額與日期。')
        : []
      emit({ content: ['已依此次決定繼續。', ...details].join('\n\n') })
    }
    send({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 600 },
        completion_tokens: 40,
        total_tokens: 1240,
      },
    })
    res.end('data: [DONE]\n\n')
  } catch (e) {
    if (!res.headersSent) res.writeHead(400)
    res.end(String(e.message))
  }
})
;(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          ledger: {
            displayName: '本機驗收',
            protocol: 'openai-completions',
            baseURL: 'http://127.0.0.1:' + server.address().port,
            apiKeyEnv: 'DEMO_LOCAL_KEY',
            models: [{ id: 'fixture', name: '對帳助手', contextWindow: 16384 }],
          },
        },
        defaultProvider: 'ledger',
        defaultModel: 'fixture',
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { DEMO_LOCAL_KEY: 'fixture' } }),
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.on('console-message', (...args) => {
      const msg = args.at(-1)?.message ?? args[2]
      if (msg) void fs.appendFile(path.join(folder, 'renderer.log'), String(msg).slice(0, 2400) + '\n')
    })
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          proof = {}
        const expr = (sel, txt) =>
          '([...document.querySelectorAll(' +
          JSON.stringify(sel) +
          ')].find(e=>!e.disabled&&e.textContent.trim()===' +
          JSON.stringify(txt) +
          '))'
        const click = async (s) => {
          await wait(() => ui('!!(' + s + ')'), 10000, s)
          await ui('(' + s + ').click()')
        }
        const fill = async (sel, text) => {
          await ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(sel) +
              ');e.focus();if(!document.hasFocus()&&e===document.activeElement)e.dispatchEvent(new FocusEvent("focusin",{bubbles:true}));' +
              'Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,"value").set.call(e,' +
              JSON.stringify(text) +
              ');e.setSelectionRange(e.value.length,e.value.length);e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
          )
        }
        const send = async (text) => {
          await fill('.session-composer .composer-input', text)
          await click('document.querySelector(\'.session-composer [aria-label="送出訊息"]:not(:disabled)\')')
        }
        const settled = () => ui('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
        const capture = async (name) => {
          await settled()
          await new Promise((r) => setTimeout(r, 140))
          const img = await win.webContents.capturePage()
          await fs.writeFile(path.join(folder, name + '.png'), img.toPNG())
        }
        const ends = (n) => wait(() => ui('window.operatorQa?.ends>=' + n), 20000, 'turn end ' + n)
        const geometry = () =>
          ui(
            `(()=>{const sc=document.querySelector('.neo-thread-body .timeline'),row=document.querySelector('.neo-thread-body .timeline-inner');return {scrollRight:sc.getBoundingClientRect().right,scrollWidth:sc.clientWidth,textWidth:row.getBoundingClientRect().width}})()`,
          )
        const compared = async (name, before) => {
          await settled()
          const after = await geometry()
          proof.geometry ??= {}
          proof.geometry[name] = { before, after }
          if (JSON.stringify(before) !== JSON.stringify(after))
            throw Error(name + ' moved the timeline ' + JSON.stringify([before, after]))
        }
        const measure = async (name, scope, items) => {
          const row = await ui(`(()=>{const node=document.querySelector(${JSON.stringify(scope)})
     const rect=node.getBoundingClientRect(), css=getComputedStyle(node)
     const controls=[...node.querySelectorAll(${JSON.stringify(items)})]
     const bounds=controls.map(q=>q.getBoundingClientRect())
     const visible=(node.querySelector('[role=listbox]')??node).getBoundingClientRect()
     return {count:controls.length,fullyVisible:bounds.filter(r=>r.top>=visible.top-1&&r.bottom<=visible.bottom+1).length,height:rect.height,width:rect.width,rows:bounds.map((r,i)=>[r.height,i?Math.round((r.top-bounds[i-1].bottom)*10)/10:null]),
       style:controls.slice(0,1).map(e=>{const s=getComputedStyle(e);return {padding:s.padding,line:s.lineHeight,gap:s.gap,margin:s.margin,minHeight:s.minHeight}}),
       horizontal:node.scrollWidth>node.clientWidth+1, viewport:rect.top>=0&&rect.bottom<=innerHeight+1&&rect.left>=0&&rect.right<=innerWidth+1,
       picker:CSS.supports('appearance','base-select')
     }})()`)
          proof.layout ??= {}
          proof.layout[name] = row
          if (!row.count || row.horizontal || !row.viewport)
            throw Error(name + ' layout ' + JSON.stringify(row))
        }
        const press = async (keyCode) => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode })
          await ui('new Promise(r=>requestAnimationFrame(()=>r(true)))')
        }
        try {
          await wait(
            () => ui("!!document.querySelector('.session-composer textarea:not(:disabled)')"),
            22000,
            'composer',
          )
          await ui(
            "window.operatorQa={ends:0,reads:[],approvals:[],policies:[]};window.neo.onEvent(e=>{if(e.type==='approval/pending'&&e.item)window.operatorQa.approvals.push(e.item);if(e.record?.fact.type==='turn/approval-policy')window.operatorQa.policies.push(e.record.fact);if(e.record?.fact.type==='turn/end')window.operatorQa.ends++;if(e.type==='model/presentation')window.operatorQa.reads.push(e.reading);if(e.type==='fault')window.operatorQa.issue=e.code});true",
          )
          await send('先確認說明的位置。')
          await wait(() => ui("!!document.querySelector('.neo-question-card')"), 15000, 'first real question')
          proof.initial = await ui(
            "(()=>{const c=document.querySelector('.neo-question-card');const rect=c.getBoundingClientRect(),input=document.querySelector('.composer-input').getBoundingClientRect();return {noMic:!c.querySelector('[aria-label*=語音],.lucide-mic'),disabled:c.querySelector('.neo-question-send').disabled,above:rect.bottom<=input.top+2,options:c.querySelectorAll('.neo-question-options button').length}})()",
          )
          const questionOn = await geometry()
          await capture('question')
          await measure('question', '.neo-question-card', '.neo-question-options button')
          await ui("document.querySelector('.neo-question-options button').focus();true")
          await press('Down')
          await wait(
            () => ui("document.activeElement===document.querySelectorAll('.neo-question-options button')[1]"),
            3300,
            'question down arrow',
          )
          await press('Space')
          await wait(
            () => ui("document.querySelectorAll('.neo-question-options button')[1].ariaPressed==='true'"),
            3300,
            'question selected',
          )
          await capture('question-choice')
          await click(expr('.neo-question-card footer button', '略過'))
          await ends(1)
          if (
            !(await ui("!document.querySelector('.neo-question-card')")) ||
            JSON.parse(answered[0]).status !== 'dismissed'
          )
            throw Error('Skip semantics')
          await compared('question', questionOn)
          await send('再確認文件放置的位置。')
          await wait(() => ui("!!document.querySelector('.neo-question-card')"), 15000, 'second question')
          await fill('.neo-question-card input', '放到 docs/ledger.md')
          await click(expr('.neo-question-card footer button', '傳送'))
          await ends(2)
          if (JSON.parse(answered[1]).answers[0].text !== '放到 docs/ledger.md') throw Error('Free text lost')
          // This fixture exercises both historical proposal policies. Only
          // install saved preferences in its private profile, between turns.
          const boot = await ui("window.neo.request('bootstrap')")
          if (!boot.propose || boot.initialSession !== 'cards' || !boot.sessionScope ||
              path.relative(path.join(folder, 'profile'), app.getPath('userData')) !== '')
            throw Error('Expected the isolated cards proposal')
          const approvalKey = JSON.stringify(['neo-workspace', boot.sessionScope, 'approval', 'cards'])
          const restoreLegacyProposal = async (policy) => {
            const note = {
              'ask-all': '讀取專案時也會詢問',
              scoped: '只允許先前授權的操作',
            }[policy]
            if (!note) throw Error('Expected a legacy approval policy')
            await wait(() => ui(`!!document.querySelector('.session-composer [aria-label="送出訊息"]') &&
              !document.querySelector('.neo-approval-request')`), 8000, 'idle proposal')
            await ui(`(() => {
              const key = ${JSON.stringify(approvalKey)}
              const newValue = JSON.stringify({ policy: ${JSON.stringify(policy)}, at: Date.now() })
              localStorage.setItem(key, newValue)
              window.dispatchEvent(new StorageEvent('storage', {key, newValue}))
            })()`)
            await wait(() => ui(`document.querySelector('.composer-approval-trigger:enabled')?.ariaLabel.includes(${JSON.stringify(note)})`),
              8000, 'restore ' + policy)
          }
          const originalSize = win.getContentSize()
          const originalBounds = win.getContentBounds()
          const viewport = async (width, height) => {
            const { workArea, scaleFactor } = screen.getDisplayMatching(originalBounds)
            const target = {
              x: workArea.x + Math.max(0, Math.floor((workArea.width - width) / 2)),
              y: workArea.y + Math.max(0, Math.floor((workArea.height - height) / 2)),
              width, height,
            }
            const observe = async () => ({
              target, contentSize: win.getContentSize(), contentBounds: win.getContentBounds(),
              ...await ui('({ innerWidth, innerHeight, devicePixelRatio })'),
              maximized: win.isMaximized(), workArea, scaleFactor, zoom: win.webContents.getZoomFactor(),
            })
            try {
              // Resize and reposition together. Keeping the smaller window's origin
              // can put the new right or bottom edge on another display.
              if (win.isMaximized()) win.unmaximize()
              win.setContentBounds(target)
              await settled()
              const [w, h] = win.getContentSize()
              if (w !== width || h !== height) {
                if (win.isMaximized()) win.unmaximize()
                win.setPosition(workArea.x, workArea.y)
                await settled()
                win.setContentSize(width, height)
              }
              return await wait(async () => {
                const size = await observe()
                return size.contentSize[0] === width && size.contentSize[1] === height &&
                  size.innerWidth === width && size.innerHeight === height && size
              }, 5000, 'progress viewport')
            } catch (error) {
              throw Error(error.message + ' ' + JSON.stringify(await observe()))
            }
          }
          const frame = () => ui(`(() => {
            const sc = document.querySelector('.neo-thread-body .timeline')
            const rect = el => {
              const { left, top, right, width, height } = el.getBoundingClientRect()
              return { left, top, right, width, height }
            }
            const approval = document.querySelector('.neo-approval-request')
            const message = [...sc.querySelectorAll('.timeline-assistant')].find(el => el.textContent.includes('對帳項目'))
            return {
              viewport: rect(sc), clientWidth: sc.clientWidth, clientHeight: sc.clientHeight,
              scrollbarX: sc.getBoundingClientRect().left + sc.clientLeft + sc.clientWidth,
              scrollTop: sc.scrollTop, maxScroll: sc.scrollHeight - sc.clientHeight,
              column: rect(sc.querySelector('.timeline-inner')), message: message && rect(message),
              ...(approval && { approval: rect(approval), approvalScroll: approval.querySelector('.neo-permission-body').scrollTop }),
              dock: rect(document.querySelector('.neo-dock')),
              input: rect(document.querySelector('.session-composer .composer-input')),
              primary: rect(document.querySelector('[data-action="composer-primary"]')),
            }
          })()`)
          const sameFrame = async (name, before) => {
            await settled()
            const after = await frame()
            if (JSON.stringify(before) !== JSON.stringify(after))
              throw Error(name + ' moved the conversation ' + JSON.stringify({ before, after }))
            return after
          }
          const panels = [
            ['progress', '.neo-progress-toggle', '.neo-progress-stack'],
            ['team', '.neo-team-toggle', '.neo-team-float'],
          ]
          const restoreBounds = async () => {
            win.setContentBounds(originalBounds)
            await wait(() => ui(`innerWidth === ${originalBounds.width} && innerHeight === ${originalBounds.height}`),
              5000, 'original size')
            await settled()
          }
          const checkPanel = async (expected, label) => {
            const state = await ui(`(${JSON.stringify(panels)}).map(([, button, panel]) => [
              document.querySelector(button).ariaExpanded, !!document.querySelector(panel)?.offsetHeight,
            ])`)
            if (!state.every(([expanded, visible], i) => visible === (i === expected) && expanded === String(visible)))
              throw Error('Unexpected floating panels after ' + label + ': ' + JSON.stringify(state))
          }
          const switchPanel = async (next, expected, before, label) => {
            await click(`document.querySelector('${panels[next][1]}:enabled')`)
            const after = await sameFrame(label, before)
            await checkPanel(expected, label)
            return after
          }
          const permissionOff = await geometry()
          await restoreLegacyProposal('ask-all')
          await send('請示範核准卡，審閱 README。')
          await wait(() => ui("!!document.querySelector('.neo-approval-request')"), 15000, 'native approval')
          await capture('permission')
          await compared('permission', permissionOff)
          await measure('permission', '.neo-approval-request', '.neo-permission-body p')
          await click('document.querySelector(\'[aria-label="更多允許選項"]\')')
          await wait(() => ui("!!document.querySelector('.neo-permission-options')"), 6000, 'repeat options')
          await capture('permission-options')
          await compared('allowMenu', permissionOff)
          await measure('allowMenu', '.neo-permission-options', '[role=menuitem]')
          if (await ui("document.querySelector('.neo-permission-options').innerText.includes('3 次')"))
            throw Error('Obsolete approval')
          await press('Escape')
          await wait(
            () => ui("!document.querySelector('.neo-permission-options')"),
            3000,
            'dismiss approval scope',
          )
          const sentBeforeChoice = requests.length
          await click("document.querySelector('.composer-approval-trigger:enabled')")
          await wait(() => ui(`document.querySelector('.composer-approval-note')?.textContent.includes('讀取專案時也會詢問') &&
            !document.querySelector('.composer-approval-menu [aria-checked=true]')`), 8000, 'retained read approval')
          await capture('approval-options')
          await click(`document.querySelector('.composer-approval-menu [role=menuitemradio][aria-label="要求核准"]')`)
          await wait(() => ui(`document.querySelector('.composer-approval-trigger:enabled')?.textContent === '要求核准'`),
            8000, 'apply ask-changes')
          await wait(
            () =>
              ui(
                "window.operatorQa.policies.length===1&&window.operatorQa.approvals.length===2&&document.querySelector('.neo-approval-request')?.textContent.includes('重新核對')",
              ),
            8000,
            'replacement approval',
          )
          proof.liveApproval = await ui(
            `(async()=>{const [first,second]=window.operatorQa.approvals,change=window.operatorQa.policies[0];let code;try{await window.neo.request('approval/decide',{sessionId:first.sessionId,token:first.token,decision:'allow'})}catch(e){code=e.code??/(?:^|Error: )([A-Z][A-Z0-9_]+)(?: · |$)/.exec(e.message)?.[1]??e.message}return {code,sameCall:first.callId===second.callId&&second.start===first.start&&first.request===second.request,fresh:first.token!==second.token,policy:change.policy,phase:change.call?.phase}})()`,
          )
          if (
            proof.liveApproval.code !== 'APPROVAL_CLOSED' ||
            !proof.liveApproval.fresh ||
            !proof.liveApproval.sameCall ||
            proof.liveApproval.phase !== 'pending' ||
            proof.liveApproval.policy !== 'ask-changes' ||
            requests.length !== sentBeforeChoice
          )
            throw Error(
              'Old grant was usable or the live call was duplicated ' + JSON.stringify(proof.liveApproval),
            )
          await capture('replacement-approval')
          // Expand the actual request so even this brief approval needs to scroll.
          const scrollApproval = async () => {
            const scroll = await ui(`(() => {
              const card = document.querySelector('.neo-approval-request')
              const body = card.querySelector('.neo-permission-body')
              body.scrollTop = 0
              const start = body.scrollTop
              body.scrollTop = body.scrollHeight
              const buttons = [...card.querySelectorAll('footer button:enabled')]
              const reachable = buttons.length >= 2 && buttons.every(button => {
                const r = button.getBoundingClientRect()
                return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
              })
              return { start, end: body.scrollTop, height: body.clientHeight,
                max: body.scrollHeight - body.clientHeight, overflow: getComputedStyle(body).overflowY, reachable }
            })()`)
            if (!scroll.reachable || !scroll.height || !['auto', 'scroll'].includes(scroll.overflow) ||
                scroll.start !== 0 || scroll.end <= 0 || Math.abs(scroll.end - scroll.max) > 1)
              throw Error('Short approval is not usable ' + JSON.stringify(scroll))
            return scroll
          }
          try {
            const size = await viewport(660, 470)
            await click("document.querySelector('.neo-approval-request .neo-permission-detail summary')")
            await settled()
            const scroll = await scrollApproval()
            const before = await frame()
            if (before.clientHeight <= 0 || before.input.height <= 0) throw Error('Missing timeline or composer')
            if (before.primary.top + before.primary.height > before.dock.top + before.dock.height + 1)
              throw Error('Short approval clips the primary composer action ' + JSON.stringify(before))
            proof.shortApproval = { size, before, scroll, panels: [] }
            for (const [i, [name]] of panels.entries()) {
              const open = await switchPanel(i, i, before, name + ' with approval')
              await capture('approval-' + name + '-short')
              const innerScroll = await scrollApproval()
              await sameFrame(name + ' approval scroll', before)
              const closed = await switchPanel(i, -1, before, name + ' closed with approval')
              proof.shortApproval.panels.push({ name, open, innerScroll, closed })
            }
            if (requests.length !== sentBeforeChoice) throw Error('Panel changed the pending approval')
          } finally {
            await restoreBounds()
          }
          await click(expr('.neo-approval-request button', '拒絕'))
          await ends(3)
          await restoreLegacyProposal('scoped')
          await send('請用公開進度摘要再說明結果。')
          await wait(
            () => ui("!!document.querySelector('.timeline-reasoning-trigger')"),
            13000,
            'readable reasoning row',
          )
          await wait(
            () =>
              ui(
                "document.querySelectorAll('.neo-progress-stack .neo-tasks li').length===5 && document.querySelectorAll('.neo-progress-stack .neo-tasks [data-status=completed]').length===2 && document.querySelector('.neo-progress-running')",
              ),
            9000,
            'complete plan including finished items available without opening sidebar',
          )
          const toggleProgress = async () => click("document.querySelector('.neo-progress-toggle')")
          await wait(() => ui("document.querySelector('.neo-progress-meter')?.textContent==='2/5'"), 4000, 'header todo count')
          if (!await ui('document.querySelector(".neo-progress-stack").hidden'))
            throw Error('Narrow progress must not cover the conversation by default')
          await toggleProgress()
          const progressLayout = () => ui(`(() => {
            const panel = document.querySelector('.neo-progress-stack')
            const rect = panel.getBoundingClientRect()
            const timeline = document.querySelector('.neo-timeline-area').getBoundingClientRect()
            const dock = document.querySelector('.neo-dock').getBoundingClientRect()
            const progress = panel.querySelector('progress')
            return {
              floating: getComputedStyle(panel).position === 'absolute' && rect.height > 0 &&
                rect.top >= timeline.top - 1 && rect.bottom <= dock.top + 1 && timeline.height > 0 &&
                rect.left >= timeline.left && rect.right <= timeline.right && rect.width < timeline.width,
              spinner: !!panel.querySelector('li .neo-progress-running'),
              done: progress.value, count: progress.max,
              active: panel.querySelector('li[data-status=in_progress]')?.innerText.trim(),
            }
          })()`)
          proof.todo = await progressLayout()
          if (
            !proof.todo.floating ||
            proof.todo.active !== '比對月結報表' ||
            !proof.todo.spinner ||
            proof.todo.done !== 2 ||
            proof.todo.count !== 5
          )
            throw Error('Missing to-do summary')
          await click("document.querySelector('.neo-progress-stack .neo-todo-progress [aria-expanded=true]')")
          await wait(() => ui("!document.querySelector('.neo-progress-stack li')?.offsetHeight"), 4000, 'collapsed todo list')
          await click("document.querySelector('.neo-progress-stack .neo-todo-progress [aria-expanded=false]')")
          await wait(() => ui("!!document.querySelector('.neo-progress-stack li')?.offsetHeight"), 4000, 'expanded todo list')
          proof.todo.rowPitch = await ui(
            `(()=>{const rows=[...document.querySelectorAll('.neo-progress-stack li')];return rows[1].getBoundingClientRect().top-rows[0].getBoundingClientRect().top})()`,
          )
          if (proof.todo.rowPitch > 28) throw Error('Too much vertical space in the single-line to-do list')
          await capture('todo-progress')
          // Both overlays expose this group. Populate it with real completed reviews
          // so scrolling is observable even at the tallest viewport.
          for (let i = 1; i <= 7; i++) {
            const review = await ui(`(async () => {
              const sessionId = 'cards'
              const { revision } = await window.neo.request('model-work/context', { sessionId })
              return window.neo.request('model-work/start', { sessionId, request: {
                kind: 'review', selection: { profile: 'ledger', model: 'fixture' },
                operationId: 'side-check-${i}', brief: '審閱四月結帳規則，第 ${i} 項', files: ['README.md'], revision,
              } })
            })()`)
            if (!review?.id) throw Error('No child ' + i)
            await wait(() => ui(`document.querySelectorAll('.neo-progress-stack .neo-agent-rows [data-state=completed]').length >= ${i}`),
              15000, 'review ' + i)
          }
          await wait(
            () =>
              ui(
                `document.querySelector('.neo-progress-stack [aria-label=子代理]')?.textContent.includes('已完成')&&!document.querySelector('.neo-progress-stack [aria-label=來源]')`,
              ),
            15000,
            'review receipt without repeating source links',
          )
          const on = await geometry()
          await toggleProgress()
          await wait(
            () => ui('document.querySelector(".neo-progress-stack").hidden'),
            4000,
            'hidden progress strip',
          )
          const off = await geometry()
          if (JSON.stringify(on) !== JSON.stringify(off))
            throw Error('Progress panel moved the timeline ' + JSON.stringify([on, off]))
          await toggleProgress()
          proof.todo.geometry = { on, off }
          await capture('overview')
          proof.overlays = []
          proof.viewports = []
          try {
            for (const [width, height] of [[1920, 1032], [1160, 790], [660, 470]]) {
              proof.viewports.push(await viewport(width, height))
              await settled()
              if (await ui("document.querySelector('.neo-progress-toggle').ariaExpanded === 'true'")) await toggleProgress()
              await settled()
              await ui(`(() => {
                const sc = document.querySelector('.neo-thread-body .timeline')
                // A scroll offset alone is compensated by the live timeline's follow-latest logic.
                sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }))
                sc.scrollTop = (sc.scrollHeight - sc.clientHeight) / 2
              })()`)
              await settled()
              const before = await frame()
              if (!before.message || before.scrollTop < 100 || before.maxScroll - before.scrollTop < 100)
                throw Error('Expected a long conversation at mid-scroll ' + JSON.stringify(before))
              if (width === 1920) await capture('overview-closed-wide')
              for (const [name, button, selector] of panels) {
                const label = name + ' ' + width + '×' + height
                const toggle = () => click(`document.querySelector('${button}:enabled')`)
                await toggle()
                await wait(() => ui(`(() => {
                  const panel = document.querySelector('${selector}')
                  return !!panel?.offsetHeight && !panel.getAnimations().length &&
                    panel.querySelectorAll('.neo-agent-rows button').length >= 7
                })()`), 5000, label + ' open')
                const open = await sameFrame(label + ' open', before)
                const panel = await ui(`(() => {
                  const el = document.querySelector('${selector}')
                  const r = el.getBoundingClientRect()
                  const area = document.querySelector('.neo-thread-body').getBoundingClientRect()
                  const list = el.querySelector('.neo-agent-rows')
                  list.scrollTop = 0
                  return {
                    floating: getComputedStyle(el).position === 'absolute' && r.top >= area.top - 1 &&
                      r.left >= area.left && r.right <= area.right && r.bottom <= area.bottom + 1 &&
                      r.width > 0 && r.width < area.width,
                    width: r.width, maxScroll: list.scrollHeight - list.clientHeight,
                    overflow: getComputedStyle(list).overflowY,
                  }
                })()`)
                if (!panel.floating || !['auto', 'scroll'].includes(panel.overflow) || panel.maxScroll <= 0 ||
                    (width === 1920 && panel.width < 300))
                  throw Error(label + ' is not a scrollable overlay ' + JSON.stringify(panel))
                if (name === 'progress' && !(await progressLayout()).floating)
                  throw Error(label + ' outside the thread')
                const suffix = width === 1920 ? 'wide' : width
                await capture((name === 'progress' ? 'overview-' : 'team-') + suffix)
                const scroll = await ui(`(() => {
                  const list = document.querySelector('${selector} .neo-agent-rows')
                  list.scrollTop = list.scrollHeight
                  return list.scrollTop
                })()`)
                if (scroll <= 0) throw Error(label + ' did not scroll')
                await sameFrame(label + ' inner scroll', before)
                await toggle()
                await wait(() => ui(`!document.querySelector('${selector}')?.offsetHeight`), 4000, label + ' closed')
                const closed = await sameFrame(label + ' close', before)
                proof.overlays.push({ name, width, height, before, open, panel, scroll, closed })
              }
              // Closing the second overlay must not bring the first one back.
              for (const [next, expected] of [[0, 0], [1, 1], [1, -1], [1, 1], [0, 0], [0, -1]]) {
                await switchPanel(next, expected, before, panels[next][0] + ' switch at ' + width)
              }
            }
            // The 1260px threshold applies to the thread, not to the window.
            const crossing = async (label, wide, expected) => {
              await settled()
              const state = await ui(`({
                threadWidth: document.querySelector('.neo-thread-body').getBoundingClientRect().width,
                active: document.querySelector('.neo-progress-toggle').dataset.active === 'true',
                progress: document.querySelector('.neo-progress-toggle').ariaExpanded,
                team: document.querySelector('.neo-team-toggle').ariaExpanded,
              })`)
              if (!state.active || (state.threadWidth >= 1260) !== wide)
                throw Error(label + ' did not exercise active work at the expected width ' + JSON.stringify(state))
              await checkPanel(expected, label)
              return state
            }
            await switchPanel(1, 1, await frame(), 'open Team while narrow')
            proof.threshold = { narrow: await crossing('narrow Team', false, 1) }
            await viewport(1920, 1032)
            proof.threshold.wide = await crossing('widen with Team open', true, 1)
            await switchPanel(1, -1, await frame(), 'close Team after widening')
            proof.threshold.closed = await crossing('Team closed while wide', true, -1)
            await viewport(1160, 790)
            await crossing('back to narrow', false, -1)
            const narrow = await frame()
            await switchPanel(0, 0, narrow, 'open progress while narrow')
            await switchPanel(0, -1, narrow, 'dismiss progress while narrow')
            await viewport(1920, 1032)
            proof.threshold.dismissed = await crossing('widen with progress dismissed', true, -1)
            const wide = await frame()
            await switchPanel(0, 0, wide, 'explicitly open wide progress')
            await switchPanel(0, -1, wide, 'dismiss wide progress')
            await viewport(660, 470)
            await crossing('narrow with progress dismissed', false, -1)
            await viewport(1920, 1032)
            proof.threshold.restored = await crossing('return to wide after dismissal', true, -1)
          } finally {
            await restoreBounds()
          }
          await ui(`(() => {
            const sc = document.querySelector('.neo-thread-body .timeline')
            sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }))
            sc.scrollTop = sc.scrollHeight
          })()`)
          if (await ui("document.querySelector('.neo-progress-stack').hidden")) await toggleProgress()
          await click("document.querySelector('.timeline-reasoning-trigger')")
          await wait(
            () => ui("document.querySelector('.timeline-reasoning')?.textContent.includes('正在核對本月')"),
            8000,
            'reasoning body',
          )
          await capture('reasoning')
          const mainKey = () =>
            ui("document.querySelector('[data-action=\"composer-primary\"]')?.getAttribute('aria-label')")
          if ((await mainKey()) !== '停止回合') throw Error('Empty busy composer did not show stop')
          await fill('.session-composer .composer-input', '下一輪再對帳')
          await wait(async () => (await mainKey()) === '加入下一回合佇列', 3000, 'one queue action')
          if (
            !(await ui(
              "!!document.querySelector('.neo-stop-link')&&document.querySelectorAll('[data-action=\"composer-primary\"]').length===1",
            ))
          )
            throw Error('Stopping with a draft is unreachable')
          await capture('busy-draft')
          await fill('.session-composer .composer-input', '')
          await wait(async () => (await mainKey()) === '停止回合', 3000, 'one stop action')
          proof.primary = ['停止回合', '加入下一回合佇列', '停止回合']
          gate.resolve()
          await ends(4)
          // The first synthetic move after a resize can report a previous
          // relatedTarget without sending pointerout. Both that direct entry
          // and a subsequent move from the editor must open the same tip.
          await wait(() => ui("!!document.querySelector('.session-composer [data-action=composer-primary][type=submit]')"),
            8000, 'idle composer after the fourth reply')
          await settled()
          const from = await ui(`(() => {
            const field = document.querySelector('.session-composer .composer-input')
            const r = field.getBoundingClientRect()
            const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
            return document.elementFromPoint(x, y) === field && { x, y }
          })()`)
          if (!from) throw Error('No visible composer at the start of the hover path')
          const ring = "document.querySelector('.neo-context-indicator')",
            point = await ui(
              '(()=>{const r=' +
                ring +
                '.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()',
            )
          win.webContents.sendInputEvent({ type: 'mouseMove', ...point })
          await wait(() => ui("!!document.querySelector('.neo-context-tip')"), 8000, 'first hover')
          proof.firstHover = await ui("document.querySelector('.neo-context-tip').textContent")
          win.webContents.sendInputEvent({ type: 'mouseMove', ...from })
          await wait(() => ui("!document.querySelector('.neo-context-tip')"), 8000, 'back to editor')
          win.webContents.sendInputEvent({ type: 'mouseMove', ...point })
          await wait(() => ui("!!document.querySelector('.neo-context-tip')"), 8000, 'hover')
          proof.hoverFromComposer = true
          proof.tooltip = await ui("document.querySelector('.neo-context-tip').textContent")
          if (proof.firstHover !== proof.tooltip) throw Error('Context reading changed on repeated entry')
          await capture('context-hover')
          win.webContents.sendInputEvent({ type: 'mouseMove', x: 45, y: 100 })
          await wait(() => ui("!document.querySelector('.neo-context-tip')"), 8000, 'tooltip dismissal')
          await click(ring)
          await wait(() => ui("!!document.querySelector('.neo-session-context')"), 8000, 'context tab')
          await ui(
            'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
          )
          const slashOff = await geometry()
          await fill('.session-composer .composer-input', '/')
          const focusCheck = await ui(
            `(()=>{const a=document.querySelector('.composer-input');return {focused:a===document.activeElement,editor:document.activeElement?.className,disabled:a?.disabled,selection:a.selectionStart,typed:a.value==='/'}})()`,
          )
          if (!focusCheck.focused || focusCheck.disabled || focusCheck.selection !== 1 || !focusCheck.typed)
            throw Error('Slash focus: ' + JSON.stringify(focusCheck))
          await wait(
            () => ui("document.querySelectorAll('.neo-slash-menu [role=option]').length===13"),
            5000,
            'all slash commands',
          ).catch(async (error) => {
            const observation = await ui(`(() => {
              const box = document.querySelector('.session-composer .composer-input')
              return {
                windowFocus: document.hasFocus(), focused: document.activeElement === box,
                slash: box?.value === '/', range: [box?.selectionStart, box?.selectionEnd],
                menu: box?.getAttribute('aria-controls'),
                items: document.querySelectorAll('.neo-slash-menu [role=option]').length,
              }
            })()`)
            throw Error(error.message + ' ' + JSON.stringify(observation))
          })
          await compared('slashOpen', slashOff)
          await capture('slash-all')
          await measure('commands', '.neo-slash-menu', '[role=option]')
          await press('Down')
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-slash-menu [aria-selected=true] code')?.textContent==='/steer'",
              ),
            3000,
            'command selection follows keyboard',
          )
          await press('Escape')
          await wait(
            () => ui("!document.querySelector('.neo-slash-menu')"),
            3000,
            'escape returns to the draft',
          )
          await compared('slashClosed', slashOff)
          await fill('.session-composer .composer-input', '/to')
          await wait(() => ui('!!document.querySelector(\'[aria-label="斜線命令"]\')'), 8000, 'slash')
          await capture('slash')
          await measure('filtered', '.neo-slash-menu', '[role=option]')
          await press('Enter')
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-side-header')?.textContent.includes('待辦')||document.querySelector('[role=tab][aria-selected=true]')?.textContent.includes('待辦')",
              ),
            8000,
            'todo shortcut',
          )
          await wait(
            () =>
              ui(
                "document.querySelectorAll('.neo-tool-sidebar .neo-tasks li').length===5&&!!document.querySelector('.neo-progress-stack .neo-todo-progress')",
              ),
            8000,
            'sidebar and progress panel keep their own todo sections',
          )
          await capture('todo-sidebar')
          await click('document.querySelector(\'[aria-label="收合右側欄"]\')')
          await send('確認清單全部完成')
          await ends(5)
          await wait(
            () =>
              ui(
                `document.querySelector('.neo-progress-stack')?.textContent.includes('待辦已完成')&&document.querySelectorAll('.neo-progress-stack .neo-tasks li').length===5&&!document.querySelector('.neo-progress-running')`,
              ),
            8000,
            'completed list remains open',
          )
          await capture('todo-completed')
          proof.completedRetained = true
          const readHead = () =>
            ui("window.neo.request('model-work/context',{sessionId:'cards'}).then(r=>r.revision)")
          proposalHead = await readHead()
          await send('建立月份索引。')
          await ends(6)
          await wait(
            () => ui("document.querySelector('.neo-turn-changes')?.textContent.includes('已編輯 1 個檔案')"),
            18000,
            'original edit',
          )
          const previous = (proposalHead = await readHead())
          await send('整理四月結帳檔案，加入文件和一份檢查。')
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-live-changes')?.textContent.includes('已變更 4 個檔案') && document.querySelector('.neo-snapshot-label')?.textContent.includes('5 個檔案')",
              ),
            32000,
            'live edit and cumulative overview',
          )
          proof.liveChanges = await ui(
            "({turn:document.querySelector('.neo-live-changes').innerText,overview:document.querySelector('.neo-snapshot-label').innerText})",
          )
          if (!proof.liveChanges.turn.includes('+6') || !proof.liveChanges.overview.includes('+7'))
            throw Error(JSON.stringify(proof.liveChanges))
          await capture('changed-live')
          win.setContentSize(1920, 1040)
          await wait(() => ui('innerWidth>1300'), 5000, 'wide changes')
          await capture('changed-wide')
          await click("document.querySelector('.neo-live-changes')")
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-turn-review .neo-reviewed-diff')?.textContent.includes('月結說明')",
              ),
            18000,
            'live sidebar',
          )
          await click('document.querySelector(\'[aria-label="收合右側欄"]\')')
          holdChanges.resolve()
          await ends(7)
          const card = "([...document.querySelectorAll('.neo-turn-changes')].at(-1))"
          await wait(
            () =>
              ui(
                card +
                  "?.textContent.includes('已編輯 4 個檔案')&&!document.querySelector('.neo-live-changes')",
              ),
            18000,
            'completed card',
          )
          await ui(card + ".scrollIntoView({block:'nearest'});true")
          proof.turnCard = await ui(
            '({summary:' +
              card +
              '.innerText,visible:' +
              card +
              ".querySelectorAll('.neo-change-file').length,restore:!!" +
              card +
              ".querySelector('[title*=復原]')})",
          )
          if (
            proof.turnCard.visible !== 3 ||
            !proof.turnCard.restore ||
            !proof.turnCard.summary.includes('顯示另外 1 個檔案')
          )
            throw Error('Card ' + JSON.stringify(proof.turnCard))
          await capture('edited')
          const cardGeometry = await geometry()
          await click(card + ".querySelector('.neo-change-more')")
          await wait(
            () => ui(card + ".querySelectorAll('.neo-change-file').length===4"),
            6000,
            'expanded changes',
          )
          await compared('expandedCard', cardGeometry)
          await click(card + ".querySelectorAll('.neo-change-file')[3]")
          await wait(
            () =>
              ui(
                "document.querySelector('.neo-turn-review .neo-reviewed-diff')?.textContent.includes('Unbalanced')",
              ),
            16000,
            'pinned file detail',
          )
          await capture('changed-detail')
          win.setContentSize(...originalSize)
          await wait(() => ui('innerWidth<1300'), 5000, 'original size with diff')
          await capture('changed-detail-narrow')
          await click('document.querySelector(\'[aria-label="收合右側欄"]\')')
          await click(card + ".querySelector('[title*=復原]')")
          await wait(
            () =>
              ui(
                "document.querySelectorAll('.neo-delivery-paths button').length===4&&document.querySelector('.neo-delivery-diff')?.textContent.includes('月結說明')",
              ),
            17000,
            'rewind all edits from this turn',
          )
          if (
            !(await ui(
              "document.querySelector('.neo-delivery-dialog').textContent.includes(" +
                JSON.stringify(previous.slice(0, 10)) +
                ')',
            ))
          )
            throw Error('Wrong rewind target')
          await capture('changed-undo')
          await click(expr('.neo-delivery-actions button', '確認復原提案'))
          await wait(
            () => ui("document.querySelector('.neo-delivery-dialog')?.textContent.includes('已新增提交')"),
            17000,
            'rewound proposal',
          )
          await click(expr('.neo-delivery-actions button', '關閉'))
          await wait(
            () =>
              ui(
                "!document.querySelector('.neo-turn-changes [title*=復原]')&&document.querySelector('.neo-snapshot-label')?.textContent.includes('1 個檔案')",
              ),
            18000,
            'post-undo overview',
          )
          proof.rewound = true
          const before = requests.length
          win.webContents.reload()
          await wait(
            () => ui("!!document.querySelector('.session-composer .composer-input')"),
            15000,
            'reopen',
          )
          // The last two turns did not update todos. Reopen the saved
          // plan from the progress button without waking a model.
          const finishedPlan = ".neo-progress-stack .neo-tasks li[data-status=completed]"
          await wait(() => ui(`document.querySelectorAll('${finishedPlan}').length === 5`),
            8000, 'previously completed todos after reload')
          if (await ui("document.querySelector('.neo-progress-stack').hidden")) await toggleProgress()
          await wait(() => ui(`document.querySelector('${finishedPlan}')?.offsetHeight > 0 &&
            document.querySelector('.neo-progress-stack .neo-todo-progress').innerText.includes('待辦已完成') &&
            !document.querySelector('.neo-progress-stack .neo-todo-progress .neo-progress-running')`),
            4000, 'review the completed plan from the floating panel')
          await capture('todo-restored')
          proof.completedAfterReload = true
          await toggleProgress()
          // The first paint can show only the three persisted tool rows.
          // Wait for the fourth, separately hydrated presentation entry before
          // opening the group. Keep this virtualized row inside the viewport.
          await wait(() => ui(`(() => {
            if (document.querySelector('.timeline-reasoning-trigger')) return true
            const prompt = [...document.querySelectorAll('.timeline-user')].find(
              (row) => row.textContent.includes('請用公開進度摘要再說明結果。'),
            )
            if (!prompt) return false
            const stage = [...document.querySelectorAll('.work-stage-heading')].find(
              (row) => prompt.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING,
            )
            if (!stage || !stage.querySelector('.work-stage-meta')?.textContent.includes('4 項活動')) return false
            stage.scrollIntoView({ block: 'center' })
            if (stage.getAttribute('aria-expanded') === 'false') stage.click()
            return !!document.querySelector('.timeline-reasoning-trigger')
          })()`), 20000, 'restored progress summary in its completed work log')
          await wait(
            () =>
              ui(
                "[...document.querySelectorAll('.neo-turn-changes')].some(e=>e.textContent.includes('已編輯 4 個檔案'))&&!document.querySelector('.neo-turn-changes [title*=復原]')",
              ),
            18000,
            'historical card kept after rewind',
          )
          proof.passiveReload = requests.length === before
          const original=await ui('window.neo.request("open",{sessionId:"cards"})')
          const initialTitle=await ui('window.neo.request("title/read",{sessionId:"cards",birth:'+JSON.stringify(original.birth)+'})')
          await click("document.querySelector('.neo-title-button')")
          await wait(()=>ui("document.querySelector('.neo-title-name')?.value==='先確認說明的位置。'"),8000,'title source')
          await click("document.querySelector('.neo-title-edit summary')")
          if(requests.length!==before)throw Error('Automatic title billing')
          await click(expr('.neo-title-edit button','使用這段文字建議標題'))
          await wait(()=>ui("document.querySelector('.neo-title-name')?.value==='月結文件的位置'"),18000,'optional title draft')
          await capture('title')
          await fill('.neo-title-name','四月月結文件')
          await click(expr('.neo-title-edit button','儲存標題'))
          await wait(()=>ui("document.querySelector('.neo-thread-heading h1')?.textContent==='四月月結文件'"),8000,'human title')
          const stale=await ui('window.neo.request("title/save",'+JSON.stringify({sessionId:'cards',birth:original.birth,expected:initialTitle.current,title:'舊寫入'})+').then(()=>false,e=>e.message.includes("TITLE_CHANGED"))')
          if(!stale)throw Error('Late title replaced the current name')
          const checked=await ui('window.neo.request("usage/statistics").then(r=>r.sessions.find(s=>s.sessionId==="cards"))')
          if(checked.title!=='四月月結文件')throw Error('Usage has stale title: '+checked.title)
          const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve))
          win.webContents.reload()
          await loaded
          await wait(()=>ui("document.querySelector('.neo-thread-heading h1')?.textContent==='四月月結文件'&&!!document.querySelector('.neo-nav-sessions [title=四月月結文件]')"),12000,'saved name reopens')
          if(requests.length!==before+1)throw Error('Duplicate title suggestion')
          proof.title={confirmed:true,paidRequests:1,staleBlocked:stale,usage:true,reopened:true}
          proof.status = await ui(
            "document.querySelector('.neo-context-indicator')?.getAttribute('aria-label')",
          )
          proof.ends = 7
          proof.skippedWithoutAnswer = true
          proof.explicitResponse = true
          proof.model = await ui("window.neo.request('bootstrap').then(b=>b.build)")
          if (
            !proof.initial.noMic ||
            !proof.initial.disabled ||
            !proof.initial.above ||
            !proof.passiveReload ||
            !proof.tooltip.includes('1,200')
          )
            throw Error('Unexpected visual result ' + JSON.stringify(proof))
          await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2))
        } catch (e) {
          await fs.writeFile(
            path.join(folder, 'error.txt'),
            String(e.stack) + '\n' + (await ui('document.body.innerText.slice(-1800)').catch(() => '')),
          )
        } finally {
          gate.resolve()
          holdChanges.resolve()
          server.closeAllConnections()
          server.close()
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
