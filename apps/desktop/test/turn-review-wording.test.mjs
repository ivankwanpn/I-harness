import { expect, it } from 'vitest'
import { label, message } from '@ih-neo/ui-language'

const summary = '本回合記錄了 {count} 個檔案的編輯操作'
const hint = '依每次已記錄的編輯加總，非檔案最終淨變更'
const heading = '本回合記錄的編輯'
const openLabel = '查看編輯紀錄'
const refresh = '重新整理本回合記錄的編輯'

it.each([
  ['zh-Hant', '本回合記錄了 1 個檔案的編輯操作', '本回合記錄了 2 個檔案的編輯操作'],
  ['zh-Hans', '本回合记录了 1 个文件的编辑操作', '本回合记录了 2 个文件的编辑操作'],
  ['en', 'This turn recorded edit operations on 1 file', 'This turn recorded edit operations on 2 files'],
])('describes cumulative recorded edits without implying a net diff in %s', (language, one, many) => {
  expect(message(language, summary, { count: '1' })).toBe(one)
  expect(message(language, summary, { count: '2' })).toBe(many)
  expect(label(language, hint)).toBe(
    {
      'zh-Hant': hint,
      'zh-Hans': '按每次已记录的编辑汇总，非文件最终净变更',
      en: 'Summed from each recorded edit, not the final net change to the files',
    }[language],
  )
  expect(label(language, heading)).toBe(
    {
      'zh-Hant': heading,
      'zh-Hans': '本回合记录的编辑',
      en: 'Edits recorded in this turn',
    }[language],
  )
  expect(label(language, openLabel)).toBe(
    { 'zh-Hant': openLabel, 'zh-Hans': '查看编辑记录', en: 'View recorded edits' }[language],
  )
  expect(label(language, refresh)).toBe(
    {
      'zh-Hant': refresh,
      'zh-Hans': '刷新本回合记录的编辑',
      en: 'Refresh edits recorded in this turn',
    }[language],
  )
})
