import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { constants } from 'node:fs'
import { open, link, copyFile, unlink } from 'node:fs/promises'
import { serializeSessionDiagnostics } from '@ih-neo/session-diagnostics'
export { projectSessionDiagnostics, serializeSessionDiagnostics } from '@ih-neo/session-diagnostics'

/** Save exactly the previewed safe format. Destination is chosen by the native dialog. Existing files stay intact. */
export async function saveDiagnosticFile(destination, report) {
  const json = serializeSessionDiagnostics(report)
  const tmp = path.join(path.dirname(destination), '.ih-diagnostic-' + randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(json, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await link(tmp, destination)
    } catch (e) {
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(e?.code)) throw e
      await copyFile(tmp, destination, constants.COPYFILE_EXCL)
    }
  } finally {
    await unlink(tmp)
  }
}
