// Independent live teammate and lead. Only the model is a loopback fixture.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const folder = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const portable = process.env.IH_NEO_QA_MODE === 'portable'

;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  const packets = []
  let seen
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 1600, prompt_tokens_details: { cached_tokens: 1100 },
      completion_tokens: 80, total_tokens: 1680 }),
    handleTool({ offered, result }) {
      const lead = offered.includes('subagent')
      packets.push({ lead, step: result?.id })
      if (!lead) {
        if (!result) return { tool: 'read_file', id: 'read', args: { path: 'README.md' } }
        return { text: 'README 記錄四月的結帳日是 30 日。' }
      }
      if (!result && packets.length === 1) return {
        tool: 'subagent', id: 'spawn', args: { name: 'audit', role: 'reviewer',
          description: '核對四月結帳日', prompt: '閱讀 README 並回報結帳日。' },
      }
      if (result?.id === 'spawn') return {
        tool: 'wait_agent', id: 'wait', args: { targets: ['audit'], timeoutMs: 15000 },
      }
      if (result?.id === 'wait') return { tool: 'list_agents', id: 'count', args: { includeUsage: true } }
      if (result?.id === 'count') seen = JSON.parse(result.content).usage
      return { text: '已核對子代理回報，四月於 30 日結帳。' }
    },
  })
  const config = process.env.IH_CONFIG_DIR
  await fs.mkdir(config, { recursive: true })
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({
    llm: { providers: { control: { displayName: 'QA', protocol: 'openai-completions',
      baseURL: peer.baseUrl, apiKeyEnv: 'QA_AGENTS', models: [{ id: 'book' }] } },
      defaultProvider: 'control', defaultModel: 'book' },
  }))
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({refs:{QA_AGENTS:'fixture'}}))
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () => setImmediate(async () => {
      const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
      const wait = async (fn, label) => {
        const until = Date.now()+25000
        while (Date.now()<until) {
          if (await fn()) return
          await delay(60)
        }
        throw Error(label)
      }
      const click = s => wait(() => ui(q => {
        const e = document.querySelector(q)
        if (!e || e.disabled) return false
        e.click()
        return true
      }, s), s)
      const cap = async name => {
        await delay(240)
        await fs.writeFile(path.join(folder, name+'.png'), (await win.webContents.capturePage()).toPNG())
      }
      const has = (sel, text) => wait(() => ui((s,t) =>
        document.querySelector(s)?.innerText.includes(t), sel, text), sel+' '+text)
      try {
        await click('.neo-team-mode-toggle[aria-checked=false]:enabled')
        await wait(() => ui(() => !!document.querySelector('.neo-team-mode-toggle[aria-checked=true]:enabled')), 'Team enabled')
        await ui(() => {
          const input = document.querySelector('.composer-input')
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input, '請安排子代理核對四月的結帳日，並列出用量。')
          input.dispatchEvent(new Event('input',{bubbles:true}))
        })
        await click('[data-action="composer-primary"][type=submit]:enabled')
        await wait(() => ui(() => {
          const allow = [...document.querySelectorAll('.neo-approval-request button')].find(b => b.textContent.trim() === '允許一次')
          if (!allow || allow.disabled) return false
          allow.click()
          return true
        }), 'approve delegation')
        await has('body','已核對子代理回報')
        await wait(() => ui(() => !!document.querySelector('[data-action="composer-primary"][type=submit]')), 'completed')
        assert.equal(seen?.byAgent.length,2)
        assert.equal(seen.complete,false)
        assert.equal(seen.byAgent.find(a=>!a.isRoot).knownTotalTokens,3360)
        const count = packets.length
        await click('.neo-team-toggle')
        await click('.neo-team-float .neo-agent-rows button')
        await has('.neo-agent-heading','已提交報告')
        await has('.neo-agent-brief','最初指派')
        await has('.neo-agent-report','最新回報')
        await has('.neo-agent-report','README 記錄四月的結帳日是 30 日。')
        await click('.neo-agent-usage > summary')
        await has('.neo-agent-usage','3,360')
        await has('.neo-agent-usage','2,200')
        await has('.neo-agent-usage','未知')
        await has('.neo-agent-usage','模型請求 2 次')
        assert.equal(await ui(() => document.querySelectorAll('.neo-agent-usage .neo-agent-metrics').length),1)
        await cap('agent-usage')
        await click('.neo-team-toggle')
        await click('.neo-team-usage-button')
        await has('.neo-team-usage',(1680*count).toLocaleString('en-US'))
        await has('.neo-team-usage > header','已核對合計')
        await has('.neo-team-usage','主代理')
        await has('.neo-team-usage','audit')
        await cap('team-usage')
        await click('.neo-team-usage button')
        await has('.neo-team-usage','3,360')
        assert.equal(packets.length,count)
        assert.equal(packets.filter(p=>!p.lead).length,2)
        await fs.writeFile(path.join(folder,'verified.json'),JSON.stringify({
          steps:packets, total:1680*count,child:3360,cacheRead:1100*count,extraModelRequests:0,
        }))
      } catch(error) {
        await fs.writeFile(path.join(folder,'error.txt'),String(error.stack)+'\n'+JSON.stringify({packets,seen})+
          '\n'+await ui(()=>document.body.innerText.slice(-1700)).catch(()=>''))
        await cap('error').catch(()=>{})
      } finally {
        await peer.close()
        app.quit()
      }
    }))
  })
  require(portable?'./src/main.cjs':path.join(source,'apps/desktop/src/main.cjs'))
})()
