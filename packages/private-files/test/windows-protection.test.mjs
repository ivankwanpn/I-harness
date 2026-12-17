import { execFileSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  ensurePrivateDirectory,
  protectWindowsPath,
  restrictPrivateDirectory,
  restrictPrivateFile,
  writeFileAtomic,
} from '@ih-neo/private-files'

const winIt = process.platform === 'win32' ? it : it.skip

async function scratch() {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), 'neo-private-acl-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

function powershell(command, env = {}) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  }).trim()
}

function currentUserSid() {
  return powershell('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
}

function sddl(target) {
  // Use the .NET access-control API directly so the test does not depend on PowerShell module autoloading.
  return powershell(
    'if ([System.IO.Directory]::Exists($env:NEO_ACL_TARGET)) { [System.IO.DirectoryInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") } else { [System.IO.FileInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") }',
    { NEO_ACL_TARGET: target },
  )
}

function parseDacl(value) {
  const match = value.match(/D:([A-Z]*)(.*)$/)
  if (!match) throw Error('No DACL in SDDL: ' + value)
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map((entry) => entry[1].split(';'))
  return { flags: match[1], aces }
}

function expectOwnerOnlyProtected(value, sid, { inheritable = false } = {}) {
  const { flags, aces } = parseDacl(value)
  expect(flags).toBe('P')
  expect(aces).toHaveLength(1)
  const [type, aceFlags, rights, , , trustee] = aces[0]
  expect(type).toBe('A')
  expect(rights).toContain('FA')
  expect(trustee).toBe(sid)
  if (inheritable) {
    expect(aceFlags).toContain('OI')
    expect(aceFlags).toContain('CI')
  }
}

winIt('sets a real protected current-user-only DACL on a file and a directory', async () => {
  const root = await scratch()
  const sid = currentUserSid()
  const file = join(root, 'secret.txt')
  await writeFileAtomic(file, 'private content')
  await protectWindowsPath(file)
  expect(await fsp.readFile(file, 'utf8')).toBe('private content')
  expectOwnerOnlyProtected(sddl(file), sid)

  const directory = join(root, 'private-dir')
  await fsp.mkdir(directory)
  await protectWindowsPath(directory)
  expectOwnerOnlyProtected(sddl(directory), sid, { inheritable: true })
})

winIt('rejects a missing path fail-closed without returning success', async () => {
  const root = await scratch()
  await expect(protectWindowsPath(join(root, 'does-not-exist'))).rejects.toThrow(/Cannot protect path/)
})

winIt('applies protection to the temporary before content, and the DACL survives rename', async () => {
  const root = await scratch()
  const sid = currentUserSid()
  const target = join(root, 'credential.json')
  let tempSddl
  await writeFileAtomic(target, '{"secret":"value"}', {
    mode: 0o600,
    async prepareTemp(tempPath) {
      await protectWindowsPath(tempPath)
      expect(await fsp.readFile(tempPath, 'utf8')).toBe('')
      tempSddl = sddl(tempPath)
    },
  })
  expectOwnerOnlyProtected(tempSddl, sid)
  expectOwnerOnlyProtected(sddl(target), sid)
  expect(await fsp.readFile(target, 'utf8')).toBe('{"secret":"value"}')
})

winIt('restrict helpers and ensurePrivateDirectory install protected DACLs on Windows', async () => {
  const root = await scratch()
  const sid = currentUserSid()
  const directory = join(root, 'private')
  await ensurePrivateDirectory(directory)
  expectOwnerOnlyProtected(sddl(directory), sid, { inheritable: true })
  const file = join(directory, 'secret.txt')
  await fsp.writeFile(file, 'secret')
  await restrictPrivateFile(file)
  expectOwnerOnlyProtected(sddl(file), sid)
  await restrictPrivateDirectory(directory)
  expectOwnerOnlyProtected(sddl(directory), sid, { inheritable: true })
})

it('explicitly rejects on non-win32 hosts', async () => {
  if (process.platform === 'win32') return
  await expect(protectWindowsPath('/tmp/example')).rejects.toThrow('win32-only')
})
