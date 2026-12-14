import fs from 'node:fs/promises'
import path from 'node:path'

// Test only an unpacked application. All product payloads are read-only in the test
// processes. Create a private manifest instead of ever writing through a hard link.
export async function preparePortableProbe(artifact, stage, main) {
  const [src, parent] = await Promise.all([fs.realpath(artifact), fs.realpath(stage)])
  const relative = path.relative(src, parent)
  if (!(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)))
    throw Error('Select a test directory outside the portable application.')
  if (!/^[a-z0-9-]+\.cjs$/.test(main)) throw Error('Invalid test launcher.')
  const manifest = path.join(src, 'resources', 'app', 'package.json')
  await fs.access(path.join(src, 'I-Harness.exe'))
  const root = path.join(parent, 'portable-test-copy')
  const app = path.join(root, 'resources', 'app')
  let linked = 0,
    copied = 0
  async function visit(dir, to) {
    await fs.mkdir(to)
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const from = path.join(dir, item.name),
        file = path.join(to, item.name)
      if (item.isDirectory()) {
        await visit(from, file)
      } else if (!item.isFile()) {
        throw Error('Expected only regular files in portable application.')
      } else if (from === manifest) {
        const pkg = JSON.parse(await fs.readFile(from, 'utf8'))
        if (pkg.main !== 'src/main.cjs') throw Error('Expected an unpacked Neo application.')
        await fs.writeFile(file, JSON.stringify({ ...pkg, main }) + '\n', { flag: 'wx' })
      } else {
        try {
          await fs.link(from, file)
          linked++
        } catch (error) {
          if (!['EXDEV', 'EPERM', 'ENOTSUP'].includes(error.code)) throw error
          await fs.copyFile(from, file, fs.constants.COPYFILE_EXCL)
          copied++
        }
      }
    }
  }
  await visit(src, root)
  const meta = await fs.lstat(path.join(app, 'package.json'))
  if (!meta.isFile() || meta.nlink !== 1) throw Error('Test launcher manifest is not independent.')
  return { root, app, linked, copied }
}
