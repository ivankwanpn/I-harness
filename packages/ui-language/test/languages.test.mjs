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
  '回合進行中':['回合进行中','Turn in progress'],
  '未取得結果':['未收到结果','No result received'],
  '結果未知':['结果未知','Outcome unknown'],
  '無法確認這筆命令是否仍在執行。':['无法确认这条命令是否仍在运行。','Unable to confirm whether this command is still running.'],
  '重試紀錄（僅供檢視）':['重试记录（仅供查看）','Retry history (read-only)'],
  '停止重試':['停止重试','Stop retrying'],
  '中斷前的回覆':['中断前的回复','Response before interruption'],
 }
 for(const [source,[hans,en]] of Object.entries(recovery)){
  expect(hasLabel(source),source).toBe(true)
  expect(label('zh-Hant',source)).toBe(source)
  expect(label('zh-Hans',source)).toBe(hans)
  expect(label('en',source)).toBe(en)
 }
 expect(message('en','剩餘 {seconds} 秒',{seconds:12})).toBe('12 s left')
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
