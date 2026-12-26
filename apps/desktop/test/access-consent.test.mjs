import { it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { accessConsent } from '../src/access-consent.cjs'

function fixture() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'neo-native-'))
  const bytes = new Map()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const token = crypto.randomUUID()
      bytes.set(token, value)
      return Buffer.from(token)
    },
    decryptString: data => bytes.get(data.toString()),
  }
  const open = (workspace = 'project') => accessConsent(home, workspace, storage)
  return { open, storage, directory: path.join(home, 'conversation-consent') }
}
const owner = ['scope', 'main', 'f'.repeat(64)]
it('does not reuse the old per-command consent for automatic commands or computer control', () => {
  const { open, directory, storage } = fixture()
  const old = JSON.stringify(['full-access-v1', path.dirname(directory), 'project', ...owner])
  fs.mkdirSync(directory)
  writeFileSync(path.join(directory, createHash('sha256').update(old).digest('hex')), storage.encryptString(old))
  expect(open().confirmed(...owner)).toBe(false)
  expect(open().remember(...owner, 0)).toBe(true)
  expect(open().confirmed(...owner)).toBe(true)
})

it('revokes a locked receipt across a restart until a fresh native confirmation', () => {
  const { open } = fixture()
  const active = open()
  expect(active.remember(...owner, 0)).toBe(true)
  const locked = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' })
  })
  try { active.forget(...owner) } finally { locked.mockRestore() }
  expect(active.confirmed(...owner)).toBe(false)
  expect(open().confirmed(...owner)).toBe(false)
  expect(active.remember(...owner, 0)).toBe(false)
  expect(active.remember(...owner, active.generation(owner[1]))).toBe(true)
  expect(open().confirmed(...owner)).toBe(true)
})
it('only reuses native consent after a restart for the same workspace and same journal generation', () => {
  const { open, directory } = fixture()
  const a = open()
  expect(a.confirmed(...owner)).toBe(false)
  expect(a.remember(...owner, 0)).toBe(true)
  const b = open()
  expect(b.confirmed(...owner)).toBe(true)
  expect(open('another').confirmed(...owner)).toBe(false)
  expect(b.confirmed('other', owner[1], owner[2])).toBe(false)
  expect(b.confirmed(owner[0], 'branch', owner[2])).toBe(false)
  expect(b.confirmed(owner[0], owner[1], 'a'.repeat(64))).toBe(false)
  expect(b.confirmed(owner[0], owner[1], undefined)).toBe(false)
  const file = path.join(directory, readdirSync(directory)[0])
  expect(readFileSync(file, 'utf8')).not.toContain('main')
  const epoch = b.generation(owner[1])
  b.forget(...owner)
  expect(b.remember(...owner, epoch)).toBe(false)
  expect(open().confirmed(...owner)).toBe(false)
  expect(b.remember(...owner, b.generation(owner[1]))).toBe(true)
  expect(open().confirmed(...owner)).toBe(true)
})
it('fails closed on unavailable system storage, corrupted bytes and copied receipts', () => {
  const { open, storage, directory } = fixture()
  const a = open()
  storage.isEncryptionAvailable = () => false
  expect(a.remember(...owner, 0)).toBe(false)
  storage.isEncryptionAvailable = () => true
  expect(a.remember(...owner, 0)).toBe(true)
  const first = readdirSync(directory)[0]
  expect(a.remember(owner[0], 'sibling', owner[2], 0)).toBe(true)
  const other = readdirSync(directory).find(file => file !== first)
  writeFileSync(path.join(directory, other), readFileSync(path.join(directory, first)))
  expect(a.confirmed(owner[0], 'sibling', owner[2])).toBe(false)
  writeFileSync(path.join(directory, first), 'full-access')
  expect(a.confirmed(...owner)).toBe(false)
  storage.decryptString = () => { throw Error('unavailable') }
  expect(a.confirmed(...owner)).toBe(false)
})
