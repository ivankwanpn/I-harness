// Only for a caller-owned synthetic process tree. Supply roles from the test harness.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const usage = 'node audit/check-idle-resources.mjs --pid PID --label LABEL --seconds N ' +
  '[--worker-pid PID]... [--renderer-pid PID]...'

function options() {
  const strings = { type: 'string', multiple: true }
  const { values: v } = parseArgs({
    options: { pid: strings, label: strings, seconds: strings, 'worker-pid': strings, 'renderer-pid': strings },
  })
  if (v.pid?.length !== 1 || v.label?.length !== 1 || !v.label[0].trim() || v.seconds?.length !== 1) return
  const seconds = Number(v.seconds[0])
  if (!/^\d+(?:\.\d+)?$/.test(v.seconds[0]) || !(seconds > 0) || !Number.isFinite(seconds)) return
  const roles = new Map()
  for (const role of ['main', 'worker', 'renderer']) {
    for (const value of v[role === 'main' ? 'pid' : role + '-pid'] ?? []) {
      const id = Number(value)
      if (!/^[1-9]\d*$/.test(value) || id > 0x7fffffff || id === process.pid) return
      if (roles.has(id) && roles.get(id) !== role) return { error: 'conflicting-roles', pid: id }
      roles.set(id, role)
    }
  }
  return { root: Number(v.pid[0]), label: v.label[0], seconds, roles }
}

function measure({ root, seconds, roles }) {
  // Only validated numbers enter PowerShell. The system-wide query projects just PID edges.
  const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
function Fail($reason, $id) {
  @{ error = $reason; pid = $id } | ConvertTo-Json -Compress
  exit 1
}
function Read-Branch([int]$id, [long]$parentStart) {
  if ($id -eq ${process.pid} -or $tree.ContainsKey($id)) { return }
  try {
    $p = Get-Process -Id $id
    $born = $p.StartTime.ToFileTimeUtc()
    if ($born -lt $parentStart) { return }  # stale parent PID
    $prior = $last[$id]
    if ($prior -and $prior.born -ne $born) { Fail 'pid-reused' $id }
    $ticks = $p.TotalProcessorTime.Ticks
    $ws = $p.WorkingSet64
    $bytes = $p.PrivateMemorySize64
    if ($p.HasExited) { Fail 'process-exited' $id }
    if ($null -in @($ticks, $ws, $bytes) -or $ticks -lt 0 -or $ws -lt 0 -or $bytes -lt 0) {
      Fail 'counter-unavailable' $id
    }
  } catch { Fail 'process-unavailable' $id }
  if ($prior) {
    $base = $prior.base
    if ($ticks -lt $prior.ticks) { Fail 'counter-regressed' $id }
  } elseif ($samples -eq 0) {
    $base = $ticks
  } elseif ($born -ge $windowStart) {
    $base = 0  # all CPU time of a new descendant falls inside this window
  } else { Fail 'missing-baseline' $id }
  $tree[$id] = [pscustomobject]@{
    pid=$id; born=$born; base=$base; ticks=$ticks; cpuTicks=($ticks-$base); ws=$ws; bytes=$bytes
  }
  foreach ($child in $children[$id]) { Read-Branch $child $born }
}

$chips = Get-CimInstance -Query 'SELECT NumberOfCores, NumberOfLogicalProcessors FROM Win32_Processor'
$cores = ($chips | Measure-Object NumberOfCores -Sum).Sum
$logical = ($chips | Measure-Object NumberOfLogicalProcessors -Sum).Sum
if ($cores -le 0 -or $logical -le 0) { Fail 'core-count-unavailable' $null }
$clock = [Diagnostics.Stopwatch]::new()
$samples = 0
$last = @{}
while ($true) {
  $children = @{}
  foreach ($row in Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId FROM Win32_Process') {
    $children[[int]$row.ParentProcessId] += @([int]$row.ProcessId)
  }
  $tree = @{}
  Read-Branch ${root} 0
  $elapsed = $clock.Elapsed.TotalSeconds
  foreach ($id in @(${[...roles.keys()].join(',')})) {
    if (!$tree.ContainsKey($id)) {
      if ($samples -eq 0) { Fail 'pid-not-in-tree' $id }
      Fail 'process-exited' $id
    }
  }
  if ($samples -eq 0) {
    $windowStart = [DateTime]::UtcNow.ToFileTimeUtc()
    $clock.Start()
  }
  foreach ($id in $last.Keys) {
    if (!$tree.ContainsKey($id)) { Fail 'process-exited' $id }
  }
  $last = $tree
  $samples++
  $remaining = ${seconds} - $elapsed
  if ($remaining -le 0) { break }
  Start-Sleep -Milliseconds ([Math]::Ceiling([Math]::Min(1.0, $remaining) * 1000))
}
@{ physicalCores=$cores; logicalProcessors=$logical; elapsedSeconds=$elapsed; samples=$samples
   rows=@($tree.Values | Select-Object pid,cpuTicks,ws,bytes) } | ConvertTo-Json -Depth 3 -Compress
`
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error || !result.stdout) return { error: 'sampling-failed' }
  const data = JSON.parse(result.stdout)
  return result.status === 0 || data.error ? data : { error: 'sampling-failed' }
}

function run() {
  let args
  try { args = options() } catch { /* Never echo arbitrary arguments or system errors. */ }
  if (!args) return { error: 'invalid-arguments', usage }
  if (args.error) return args
  if (process.platform !== 'win32') return { error: 'windows-required' }
  const { label, root, seconds, roles } = args
  const { rows, ...info } = measure(args)
  if (info.error) return { label, ...info }
  function summary(group) {
    const sum = key => group.reduce((n, row) => n + row[key], 0)
    const cpuSeconds = sum('cpuTicks') / 1e7
    return {
      pids: group.map(row => row.pid).sort((a, b) => a - b),
      cpuSeconds, avgOneCorePercent: 100 * cpuSeconds / info.elapsedSeconds,
      workingSetSumBytes: sum('ws'), privateBytes: sum('bytes'),
    }
  }
  const groups = {}
  for (const role of ['main', 'worker', 'renderer', 'other']) {
    groups[role] = summary(rows.filter(row => (roles.get(row.pid) ?? 'other') === role))
  }
  return {
    label, root, requestedSeconds: seconds, ...info, total: summary(rows), groups,
    memoryNote: 'Final sample. Working sets can count shared pages repeatedly and do not measure total physical RAM.',
  }
}

let result
try { result = run() } catch { result = { error: 'sampling-failed' } }
if (result.error) process.exitCode = 1
console.log(JSON.stringify(result))
