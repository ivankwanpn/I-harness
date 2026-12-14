import { parentPort, workerData } from 'node:worker_threads'
import path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { searchContent, workspaceSearchSource } from '@ih-neo/workspace-tools'
import { trackedAndUnignoredFiles, initialProposalContents, openGitProposal } from '@ih-neo/git-workspace'

const { source, args, cancelled } = workerData
const controller = new AbortController(),
  { signal } = controller
parentPort.on('message', (message) => {
  if (message === 'cancel') controller.abort()
})
function check() {
  if (Atomics.load(cancelled, 0)) controller.abort()
  signal.throwIfAborted()
}
async function verifyDirectory() {
  const actual = await realpath(source.workspace),
    identity = await stat(actual, { bigint: true })
  if (path.relative(source.workspace, actual) || identity.dev !== source.dev || identity.ino !== source.ino)
    throw Object.assign(Error('The workspace directory changed during source search.'), {
      code: 'WORKSPACE_CHANGED',
      publicMessage: 'The workspace directory changed during source search.',
    })
}
try {
  await verifyDirectory()
  const page = await searchContent(
    async (signal) => {
      if (source.binding)
        return (await openGitProposal(source.workspace, source.binding)).contentSource(
          signal,
          source.revision,
        )
      if (source.initial) return initialProposalContents(source.workspace, signal)
      return workspaceSearchSource(source.workspace, source, trackedAndUnignoredFiles, signal)
    },
    args,
    signal,
    check,
    source.progress ? (progress) => parentPort.postMessage({ progress }) : undefined,
  )
  await verifyDirectory()
  check()
  parentPort.postMessage({ page })
} catch (error) {
  parentPort.postMessage({
    error: {
      code: error.publicMessage ? error.code : 'SOURCE_SEARCH_FAILED',
      message: error.publicMessage ?? 'Could not complete the search of the selected source.',
    },
  })
} finally {
  parentPort.close()
}
