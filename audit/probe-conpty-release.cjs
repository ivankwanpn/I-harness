const assert = require('node:assert/strict')
const fs = require('node:fs')
const [nativePackage, mode, receipt] = process.argv.slice(2)
const pty = require(nativePackage)
const quiet = mode === 'quiet'
assert(quiet || mode === 'natural')
const childProgram = quiet
  ? "process.stdout.write('PTY_READY\\n');setInterval(()=>{},1000)"
  : "setTimeout(()=>{for(let n=0;n<120;n++)process.stdout.write('row_'+String(n).padStart(3,'0')+'_end\\r\\n');process.stdout.write('FINAL_DRAIN_🦊\\r\\n')},100)"
const terminal = pty.spawn(process.execPath, ['-e', childProgram], {
  useConptyDll: true,
  name: 'xterm-256color',
  cols: 120,
  rows: 30,
  cwd: process.cwd(),
  env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP },
})
let output = '',
  stopping = false
terminal.onData((text) => {
  output += text
  if (quiet && !stopping && output.includes('PTY_READY')) {
    stopping = true
    setTimeout(() => terminal.kill(), 100)
  }
})
terminal.onExit(({ exitCode }) => {
  const rows = new Set(output.match(/row_\d{3}_end/g) ?? [])
  assert(quiet ? stopping : exitCode === 0 && rows.size === 120 && output.includes('FINAL_DRAIN_🦊'))
  fs.writeFileSync(
    receipt,
    JSON.stringify({
      mode,
      pid: terminal.pid,
      terminalCode: exitCode,
      rows: rows.size,
      tail: output.includes('FINAL_DRAIN_🦊'),
    }),
  )
})
// The supervising test requires a real native exit. The child has no explicit process.exit or unref shortcut.
