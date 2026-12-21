const {app}=require('electron'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http')
const dir=process.env.IH_NEO_QA_FOLDER,root=process.env.IH_NEO_QA_SOURCE,mode=process.env.IH_NEO_QA_MODE
const wait=async(fn,ms,label)=>{const end=Date.now()+ms;while(Date.now()<end){const a=await fn();if(a)return a;await new Promise(r=>setTimeout(r,45))}throw Error(label)}
const blockers=[],packets=[],server=http.createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks)),t=JSON.stringify(body.messages),name=body.model;packets.push({t,name})
 res.writeHead(200,{'content-type':'text/event-stream'});const send=(delta,finish=null)=>res.write('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})+'\n\n')
 send({content:'工作進行中。'});const held=blockers.shift();if(held){held.seen();await held.promise}send({},'stop');res.end('data: [DONE]\n\n')
})
const hold=()=>{const v=Promise.withResolvers(),start=Promise.withResolvers();blockers.push({promise:v.promise,seen:start.resolve});return {seen:start.promise,release:v.resolve}}
;(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const cfg=process.env.IH_CONFIG_DIR;await fs.mkdir(cfg,{recursive:true});await fs.writeFile(path.join(cfg,'settings.json'),JSON.stringify({llm:{providers:{main:{displayName:'QA',protocol:'openai-completions',baseURL:'http://127.0.0.1:'+server.address().port,apiKeyEnv:'QA_TOKEN',models:[{id:'qa'}]}},defaultProvider:'main',defaultModel:'qa'}}));await fs.writeFile(path.join(cfg,'credentials.json'),JSON.stringify({refs:{QA_TOKEN:'fixture'}}))
 app.once('browser-window-created',(_,win)=>{win.webContents.setBackgroundThrottling(false);win.webContents.once('did-finish-load',()=>setImmediate(async()=>{const ui=s=>win.webContents.executeJavaScript(s),holds=[]
 const click=async s=>{await wait(()=>ui('!!('+s+')'),8000,s);await ui('('+s+').click()')},set=async(sel,v)=>ui('(()=>{const e=document.querySelector('+JSON.stringify(sel)+');e.focus();if(!document.hasFocus()&&document.activeElement===e)e.dispatchEvent(new FocusEvent("focusin",{bubbles:true}));const C=e instanceof HTMLSelectElement?HTMLSelectElement:HTMLTextAreaElement;Object.getOwnPropertyDescriptor(C.prototype,"value").set.call(e,'+JSON.stringify(v)+');e.dispatchEvent(new Event(e instanceof HTMLSelectElement?"change":"input",{bubbles:true}));return true})()')
 const gear=()=>click("([...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='設定'||b.title==='設定'))"),input='.session-composer .composer-input',main='.session-composer [data-action=composer-primary]'
 const send=async(txt,aria)=>{await set(input,txt);await click("document.querySelector("+JSON.stringify(main+'[aria-label="'+aria+'"]:not(:disabled)')+")")}
 try{await wait(()=>ui("!!document.querySelector('.composer-input:not(:disabled)')"),16000,'composer')
 await ui("window.deliveryQA={facts:[]};window.neo.onEvent(e=>{if(e.record?.fact)window.deliveryQA.facts.push(e.record.fact)});true")
 const facts=type=>ui("window.deliveryQA.facts.filter(f=>f.type==="+JSON.stringify(type)+").length")
 for(const pref of ['steer','queue']){
  await gear();await set('[aria-label="回合進行中按送出"]',pref);await click("document.querySelector('[aria-label=\"返回會話\"]')")
  const gate=hold();holds.push(gate);const ends=await facts('turn/end'),inputs=await facts('input/admitted'),steer=await facts('steer/admitted')
  await send('處理對帳 '+pref,'送出訊息');await gate.seen;await wait(()=>ui("document.querySelector('[data-action=composer-primary]')?.getAttribute('aria-label')==='停止回合'"),6000,'one stop button')
  if(await ui("!!document.querySelector('.session-composer [aria-label^=\"旁問\"]')"))throw Error('Always visible side question')
  await send('補充四月 '+pref,pref==='steer'?'引導目前回合':'加入下一回合佇列')
  if(pref==='steer'){await wait(async()=>await facts('steer/admitted')===steer+1,9000,'steer was not accepted');if(await facts('input/admitted')!==inputs+1)throw Error('Steer turned into queue')}
  else {await wait(async()=>await facts('input/admitted')===inputs+2,9000,'queue receipt');if(await facts('steer/admitted')!==steer)throw Error('Queue turned into steer')}
  gate.release();await wait(async()=>await facts('turn/end')===ends+(pref==='steer'?1:2),16000,'foreground not settled')
 }
 const asideGate=hold();holds.push(asideGate);const previousEnd=await facts('turn/end'),priorWire=packets.length
 await send('前景繼續核對','送出訊息');await asideGate.seen
 await set(input,'/btw');await wait(()=>ui("!!document.querySelector('.neo-slash-menu [role=option]')"),5000,'side question discovery');await click("document.querySelector('.neo-slash-menu [role=option]')")
 if(packets.length!==priorWire+1)throw Error('Opening /btw unexpectedly sent a request')
 const side='.neo-side-chat textarea'
 await wait(()=>ui("!!document.querySelector('.neo-side-chat textarea:enabled')"),5000,'side chat page')
 await set(side,'旁問這個月份是幾月？')
 await click("document.querySelector('.neo-side-chat button[type=submit]:enabled')")
 await wait(async()=>await facts('aside/end')===1,9000,'side answer')
 if(await facts('turn/end')!==previousEnd)throw Error('Side question interrupted the held foreground')
 asideGate.release();await wait(async()=>await facts('turn/end')===previousEnd+1,9000,'foreground resumed')
 const result={sideAnswerBeforeMain:true,openingCommandMadeNoRequest:true,steer:await facts('steer/admitted'),applied:await facts('steer/applied'),ordinary:await facts('input/admitted'),ended:await facts('turn/end'),sideQuestions:await facts('aside/admitted'),wire:packets.length,build:await ui("window.neo.request('bootstrap').then(b=>b.build)")};await fs.writeFile(path.join(dir,'verified.json'),JSON.stringify(result,null,2))
 }catch(e){await fs.writeFile(path.join(dir,'error.txt'),String(e.stack)+'\n'+await ui('document.body.innerText.slice(-1700)').catch(()=>''))}finally{holds.forEach(x=>x.release());server.closeAllConnections();server.close();app.quit()}
 }))});require(mode==='portable'?'./src/main.cjs':path.join(root,'apps/desktop/src/main.cjs'))
})()