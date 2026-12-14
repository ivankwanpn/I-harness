// Fault injection for one disposable CLI child, scoped to its own repository.
const childProcess = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const fixture = fs.realpathSync(process.env.IH_NEO_PATCH_FIXTURE)
const phase = process.env.IH_NEO_PATCH_CUT
if (!['before', 'after', 'lost-ack'].includes(phase)) throw Error('Invalid cut phase')
const spawn = childProcess.spawn
childProcess.spawn = function (program, args, options) {
  if (
    !/^git(?:\.exe)?$/i.test(path.basename(program)) ||
    !args?.includes('update-ref') ||
    !args.includes('--stdin') ||
    !options?.cwd ||
    path.relative(fixture, options.cwd) !== ''
  )
    return spawn.apply(this, arguments)
  if (phase === 'before') process.exit(73)
  const child = spawn.apply(this, arguments)
  if (phase === 'after') {
    child.prependOnceListener('close', (code) => {
      if (code === 0) process.exit(74)
    })
  } else {
    const emit = child.emit
    child.emit = function (event, ...values) {
      if (event === 'close' && values[0] === 0) values[0] = 75
      return emit.call(this, event, ...values)
    }
  }
  return child
}
syncBuiltinESMExports()
