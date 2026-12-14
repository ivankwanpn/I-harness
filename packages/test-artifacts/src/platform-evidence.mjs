const utf8 = new TextDecoder('utf-8', { fatal: true })
const packageName = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/iu

// Treat a field as a unit. Dropping one unknown alternative could turn an
// ambiguous declaration into a false restriction. Never return free-form text.
const platforms = {
  os: new Set('aix android darwin freebsd haiku linux netbsd openbsd os400 sunos win32 cygwin'.split(' ')),
  cpu: new Set('arm arm64 ia32 loong64 mips mipsel ppc ppc64 riscv64 s390 s390x x64 wasm32'.split(' ')),
  libc: new Set(['glibc', 'musl']),
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseManifest(bytes) {
  if (!bytes) return
  try {
    const value = JSON.parse(utf8.decode(bytes))
    if (object(value)) return value
  } catch {
    // Only decoding and parsing are optional. Errors reading the verified tree
    // (including cancellation and changes during import) must still propagate.
  }
}

function directNames(pkg, unresolved) {
  const names = new Set(['vitest'])
  if (!pkg || (pkg.optionalDependencies !== undefined && !object(pkg.optionalDependencies))) {
    unresolved.add(null)
    return names
  }
  for (const section of [pkg.dependencies, pkg.devDependencies]) {
    if (section === undefined) continue
    if (!object(section)) {
      unresolved.add(null)
      continue
    }
    for (const [name, spec] of Object.entries(section)) {
      if (Object.hasOwn(pkg.optionalDependencies ?? {}, name) || name === 'vitest') continue
      if (name.length > 214 || !packageName.test(name) || typeof spec !== 'string') {
        unresolved.add(name)
        continue
      }
      names.add(name)
    }
  }
  return names
}

function constraints(name, pkg, unresolved) {
  const requirement = { name }
  for (const [field, known] of Object.entries(platforms)) {
    const value = pkg[field]
    if (value === undefined) continue
    const list = Array.isArray(value) ? value : [value]
    if (
      !list.length ||
      !list.every((item) => typeof item === 'string' && known.has(item.replace(/^!/, '')))
    ) {
      unresolved.add(name)
      continue
    }
    requirement[field] = [...new Set(list)]
  }
  return requirement
}

function nativeEntry(installed, dir, pkg) {
  // Conditional exports can bypass main. Do not choose a platform, interpret
  // JS dispatchers, or search for other binaries in the package.
  if (pkg.exports !== undefined && pkg.exports !== pkg.main) return
  const relative = pkg.main.replace(/^\.\//, '')
  if (relative.split('/').some((part) => !part || part === '.' || part === '..' || part === 'node_modules'))
    return
  const file = installed.resolve(dir, relative)
  if (file?.info.isFile() && file.name.startsWith(dir.name + '/')) return file
}

// Known e_machine values by EI_CLASS and EI_DATA. An arbitrary nonzero value
// would otherwise look like a conflict with every known runtime.
const elfMachines = {
  1: { 1: [3, 8, 40, 243], 2: [8, 20, 22, 40] }, // ELF32, little / big endian
  2: { 1: [8, 21, 62, 183, 243, 258], 2: [8, 21, 22, 183] }, // ELF64
}

function elfMachine(head, fileSize) {
  const machines = elfMachines[head[4]]?.[head[5]]
  const wide = head[4] === 2
  const little = head[5] === 1
  const headerSize = wide ? 64 : 52
  if (!machines || head.length < headerSize) return

  // EI_VERSION and e_version must both be EV_CURRENT. A .node entry is
  // a shared object (ET_DYN). EI_DATA applies to every multibyte field.
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const u16 = (at) => view.getUint16(at, little)
  if (head[6] !== 1 || view.getUint32(20, little) !== 1 || u16(16) !== 3) return
  if (u16(wide ? 52 : 40) !== headerSize) return

  // The declared program table may extend beyond the first chunk.
  const offset = wide ? Number(view.getBigUint64(32, little)) : view.getUint32(28, little)
  const stride = u16(wide ? 54 : 42)
  const count = u16(wide ? 56 : 44)
  if (offset || count) {
    if (!count || offset < headerSize || stride !== (wide ? 56 : 32)) return
    if (offset + count * stride > fileSize) return
  }
  const machine = u16(18)
  if (machines.includes(machine)) return machine
}

function peDll(head, fileSize) {
  if (head.length < 64 || head.readUInt16BE(0) !== 0x4d5a) return false
  const offset = head.readUInt32LE(0x3c)
  const optional = offset + 4 + 20 // PE signature and COFF header
  if (offset < 64 || optional > head.length || head.readUInt32BE(offset) !== 0x50450000) return false
  const machine = head.readUInt16LE(offset + 4)
  const sections = head.readUInt16LE(offset + 6)
  const size = head.readUInt16LE(offset + 20)
  const flags = head.readUInt16LE(offset + 22)
  if ((flags & 0x2002) !== 0x2002) return false // IMAGE_FILE_DLL | IMAGE_FILE_EXECUTABLE_IMAGE
  if (sections > 96 || optional + size + sections * 40 > fileSize) return false
  if (size < 96 || optional + size > head.length) return false
  const magic = head.readUInt16LE(optional)
  let directories
  if (magic === 0x20b && [0x8664, 0xaa64, 0xa641, 0xa64e].includes(machine)) directories = 112
  else if (magic === 0x10b && [0x14c, 0x1c4].includes(machine)) directories = 96
  else return false
  if (size < directories) return false
  const count = head.readUInt32LE(optional + directories - 4)
  return directories + count * 8 <= size
}

function machLibrary(head, magic, fileSize) {
  const wide = magic === 0xfeedfacf || magic === 0xcffaedfe
  if (!wide && magic !== 0xfeedface && magic !== 0xcefaedfe) return false
  const headerSize = wide ? 32 : 28
  if (head.length < headerSize) return false
  const little = magic === 0xcffaedfe || magic === 0xcefaedfe
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const cpu = view.getUint32(4, little)
  const type = view.getUint32(12, little)
  if (type !== 6 && type !== 8) return false // MH_DYLIB or MH_BUNDLE
  const arch = cpu - (wide ? 0x01000000 : 0) // CPU_ARCH_ABI64
  if (little ? ![7, 12].includes(arch) : arch !== 18) return false // x86, ARM or PowerPC
  const commands = view.getUint32(16, little)
  const size = view.getUint32(20, little)
  if (!commands) return size === 0
  return size >= commands * 8 && size % (wide ? 8 : 4) === 0 && headerSize + size <= fileSize
}

function nativeHeader(head, fileSize) {
  const magic = head.length >= 4 ? head.readUInt32BE(0) : undefined
  if (magic === 0x7f454c46) {
    const machine = elfMachine(head, fileSize)
    if (machine !== undefined) return { format: 'elf', machine }
  } else if (peDll(head, fileSize)) return { format: 'pe' }
  else if (machLibrary(head, magic, fileSize)) return { format: 'mach-o' }
  return { format: 'unknown' }
}

export async function preparePlatformEvidence(selected, vitest, installed) {
  const requirements = []
  const unresolved = new Set()
  const bindings = new Map()
  const names = directNames(parseManifest(selected), unresolved)
  for (const name of [...names].sort()) {
    const runner = name === 'vitest'
    const dir = runner ? undefined : installed.find(name)
    const pkg = runner ? vitest : parseManifest(await installed.manifest(dir))
    if (!pkg) {
      unresolved.add(name)
      continue
    }
    const requirement = constraints(name, pkg, unresolved)
    // The verified runner uses its vitest.mjs bin, independently of its library main.
    if (!runner && typeof pkg.main === 'string' && pkg.main.endsWith('.node')) {
      const file = nativeEntry(installed, dir, pkg)
      if (file) {
        if (!bindings.has(file)) bindings.set(file, [])
        bindings.get(file).push(requirement)
        requirements.push(requirement)
        continue
      }
      unresolved.add(name)
    }
    if (requirement.os || requirement.cpu || requirement.libc) requirements.push(requirement)
  }

  return {
    // The archive reader supplies a filled first chunk even when the binary
    // sorts before its manifest. Only explicitly resolved main files are probed.
    observe(record, head) {
      const matches = bindings.get(record)
      if (!matches) return
      const native = nativeHeader(head, Number(record.info.size))
      for (const requirement of matches) {
        requirement.native = native
        if (native.format === 'unknown') unresolved.add(requirement.name)
      }
    },
    get result() {
      return { schema: 1, requirements, unresolved: unresolved.size }
    },
  }
}
