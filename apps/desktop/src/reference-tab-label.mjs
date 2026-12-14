const short = (config) => {
  if (!config) return null
  const parts = config.split('/'),
    name = parts.pop()
  return name === 'tsconfig.json' || name === 'jsconfig.json' ? (parts.at(-1) ?? '根目錄') : name
}
export function referenceTabLabel(key, tabs, jobs) {
  if (!key.startsWith('job:')) return
  const opened = new Set(tabs.filter((k) => k.startsWith('job:')).map((k) => k.slice(4)))
  const peers = jobs.filter((j) => j.kind === 'find_references' && opened.has(j.id)),
    job = peers.find((j) => key === 'job:' + j.id)
  if (!job) {
    if (jobs.some((j) => j.kind === 'find_related_code' && key === 'job:' + j.id)) return '相關程式碼'
    const rename = jobs.find((j) => j.kind === 'preview_symbol_rename' && key === 'job:' + j.id)
    return rename ? (rename.renameTo ? '改名 · ' + rename.renameTo : '符號重新命名') : undefined
  }
  if (peers.length === 1) return '符號引用'
  const name = short(job.referenceConfig) ?? '工作收據'
  if (!peers.some((j) => j !== job && short(j.referenceConfig) === name) && job.referenceConfig)
    return '引用 · ' + name
  if (job.referenceConfig && !peers.some((j) => j !== job && j.referenceConfig === job.referenceConfig))
    return '引用 · ' + job.referenceConfig
  return '引用 · ' + name + ' · ' + job.id.slice(-6)
}
