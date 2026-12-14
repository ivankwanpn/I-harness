import { watch } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { bindWorkspace } from './workspace.mjs'

export function createWorkspaceWatch(root, options) {
  return bindWorkspace(root, options, { lstat, watch })
}
