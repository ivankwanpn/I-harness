export const roles = {
  architect: '架構分析',
  test_engineer: '測試檢視',
  implementer: '編輯建議',
  reviewer: '獨立複核',
  diagnostician: '問題診斷',
  coordinator: '統籌',
}
export function roleName(team, key) {
  const name = team.roles[key]?.name
  return name && name !== key ? name : Object.hasOwn(roles, key) ? roles[key] : key
}
