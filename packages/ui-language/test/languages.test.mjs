import { readFileSync, readdirSync } from 'node:fs'
import { test, expect } from 'vitest'
import {languageFrom,label,languages,hasLabel,message} from '../src/index.ts'

test('offers native names independently of the current language', ()=>{
  expect(languages.map(x=>x.label)).toEqual(['繁體中文','简体中文','English'])
  for(const value of ['zh-Hant','zh-TW','zh_hk','zh-Hant-CN','zz',null,32,{}]){
    expect(languageFrom(value)).toBe('zh-Hant')
  }
  for(const value of ['zh-CN','zh_SG','zh-Hans','zh-Hans-TW']){
    expect(languageFrom(value)).toBe('zh-Hans')
  }
  for(const value of ['en','EN-US','en_GB'])expect(languageFrom(value)).toBe('en')
})
test('leaves values, whitespace and unknown messages alone',()=>{
  expect(message('en','第 {column} 欄',{column:7})).toBe('Column 7')
  expect(message('en','已編輯 {count} 個檔案',{count:1})).toBe('Edited 1 file')
  expect(message('en','已編輯 {count} 個檔案',{count:100})).toBe('Edited 100 files')
  expect(message('en','第 {attempt} 次',{attempt:2})).toBe('Attempt 2')
  expect(message('en','{reported}／{total} 次',{reported:1,total:2})).toBe('1 of 2 attempts')
  expect(message('en','{x}',{x:'{y|one|many}',y:2})).toBe('{y|one|many}')
  expect(label('en','  介面語言 ')).toBe('  Interface language ')
  expect(label('zh-Hans','介面語言')).toBe('界面语言')
  expect(label('zh-Hant','介面語言')).toBe('介面語言')
  expect(label('en','__proto__')).toBe('__proto__')
  expect(label('en','新檔案名：介面語言.md')).toBe('新檔案名：介面語言.md')
  expect(hasLabel('toString')).toBe(false)
  expect(message('en','{file} {n} {x} {constructor}',{file:'介面語言 {n} $&',n:0})).toBe('介面語言 {n} $& 0 {x} {constructor}')
})
test('ships Traditional Chinese, Simplified Chinese and English labels for command recovery',()=>{
 const recovery={
  '原請求指令':['原请求指令','Original request command '],
  '指令可能已執行，或仍有衍生的子程序在背景執行。':['指令可能已执行，或仍有衍生的子进程在后台执行。','The command may have run, or its descendant processes may still be running in the background.'],
  '請先檢查系統程序、工作區檔案及已保存的輸出，核對實際結果。':['请先检查系统进程、工作区文件及已保存的输出，核对实际结果。','Check system processes, workspace files, and saved output first to verify what actually happened.'],
  '確認只會結束本回合，不會重送指令、終止仍在執行的程序或啟動佇列中的工作。':['确认只会结束本回合，不会重新发送指令、终止仍在执行的进程或启动队列中的任务。','Confirming only ends this turn. It won’t resend the command, terminate processes that are still running, or start queued work.'],
 }
 for(const [source,[hans,en]] of Object.entries(recovery)){
  expect(hasLabel(source),source).toBe(true)
  expect(label('zh-Hant',source)).toBe(source)
  expect(label('zh-Hans',source)).toBe(hans)
  expect(label('en',source)).toBe(en)
 }
 expect(label('en','原請求指令 ')).toBe('Original request command ')
})
test('every shipped UI message has both translations and keeps its parameters',()=>{
 const dir=new URL('../src/messages/',import.meta.url)
 let n=0
 const params=s=>[...s.matchAll(/\{\w+\}/g)].map(x=>x[0]).sort()
 for(const file of readdirSync(dir).filter(s=>s.endsWith('.json'))){
  const records=JSON.parse(readFileSync(new URL(file,dir),'utf8'))
  for(const [key,pair]of Object.entries(records)){
   if(!Array.isArray(pair)||pair.length!==2||pair.some(v=>typeof v!=='string'||!v.trim()))
    throw Error(file+' incomplete: '+key)
   if(!hasLabel(key))throw Error(file+' missing: '+key)
   for(const value of pair)expect(params(value),key).toEqual(params(key))
   n++
  }
 }
 expect(n).toBeGreaterThan(2500)
})
