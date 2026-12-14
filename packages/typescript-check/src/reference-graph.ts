import { posix } from 'node:path'
import ts from 'typescript'
import type { snapshotSystem } from './filesystem.ts'
import type { TypeScriptCheckIssue } from './index.ts'

type SnapshotFileSystem = ReturnType<typeof snapshotSystem>
type ReportIssue = (issue: TypeScriptCheckIssue) => void
type ReportErrors = (errors: readonly ts.Diagnostic[], config: string) => void

interface ProjectConfig {
  path: string
  parsed: ts.ParsedCommandLine
  references: ProjectConfig[]
}

type ReferenceProgram = ts.Program & {
  getCompilerOptionsForFile(file: ts.SourceFile): ts.CompilerOptions
  getFileProcessingDiagnostics(): readonly unknown[] | undefined
  getResolvedModuleFromModuleSpecifier(
    specifier: ts.StringLiteralLike,
    source: ts.SourceFile,
  ): ts.ResolvedModuleWithFailedLookupLocations | undefined
}

export interface ReferenceProject {
  open(overlay?: ReadonlyMap<string, string>): ts.LanguageService
  sources: ReadonlyMap<string, readonly string[]>
}

// This is the same output-path calculation that populates the compiler's
// source-of-project-reference redirect table, including virtual declarations.
const { getCommonSourceDirectoryOfConfig, getOutputDeclarationFileName, isDeclarationFileName } =
  ts as typeof ts & {
    getCommonSourceDirectoryOfConfig(config: ts.ParsedCommandLine, ignoreCase: boolean): string
    getOutputDeclarationFileName(
      file: string,
      config: ts.ParsedCommandLine,
      ignoreCase: boolean,
      commonDirectory: () => string,
    ): string
    isDeclarationFileName(file: string): boolean
  }

export function loadReferenceGraph(
  fs: SnapshotFileSystem,
  root: string,
  parse: (path: string) => ts.ParsedCommandLine | undefined,
  reportIssue: ReportIssue,
  reportErrors: ReportErrors,
) {
  const configs = new Map<string, ProjectConfig>()
  const visiting = new Set<string>()
  let failed = false

  function unsupported(path: string, message: string) {
    failed = true
    reportIssue({ code: 'unsupported', file: fs.display(path), message })
  }

  function visit(path: string): ProjectConfig | undefined {
    const id = fs.canonical(path)
    if (visiting.has(id)) {
      failed = true
      const stack = [...visiting]
      const cycle = stack.slice(stack.indexOf(id)).map((key) => configs.get(key)!.path)
      cycle.push(path)
      reportIssue({
        code: 'input',
        file: fs.display(path),
        message:
          'The TypeScript project references contain a cycle: ' + cycle.map(fs.display).join(' -> ') + '.',
      })
      return undefined
    }
    const previous = configs.get(id)
    if (previous) return previous
    const parsed = parse(path)
    if (!parsed) {
      failed = true
      return undefined
    }
    reportErrors(parsed.errors, fs.display(path))
    if (parsed.errors.some(({ category }) => category === ts.DiagnosticCategory.Error)) failed = true
    const config: ProjectConfig = { path, parsed, references: [] }
    configs.set(id, config)
    visiting.add(id)
    for (const ref of parsed.projectReferences ?? []) {
      const child = visit(ts.resolveProjectReferencePath(ref))
      if (child && !config.references.includes(child)) config.references.push(child)
    }
    visiting.delete(id)
    return config
  }

  const selected = visit(root)
  if (!selected || failed) return undefined
  const outputs = new Map<string, string>()
  const identities = new Map<string, string>()
  const { system } = fs
  const multiProject = configs.size > 1

  if (multiProject) {
    const redirected = new Set<ProjectConfig>()
    for (const { path, parsed, references } of configs.values()) {
      if (!parsed.fileNames.length) continue
      if (parsed.options.outFile) {
        unsupported(
          path,
          'Bundled TypeScript project outputs cannot be mapped to individual snapshot sources.',
        )
        continue
      }
      if (references.length && parsed.options.disableSourceOfProjectReferenceRedirect) {
        unsupported(path, 'The effective config disables source redirects for TypeScript project references.')
      }

      // TypeScript indexes transitively referenced sources by path. Multiple
      // owners in this program would silently pick one owner's options.
      const seen = new Set<ProjectConfig>()
      const owners = new Map<string, ProjectConfig>()
      const pending = [...references]
      for (const ref of pending) {
        if (seen.has(ref)) continue
        seen.add(ref)
        redirected.add(ref)
        pending.push(...ref.references)
        for (const file of ref.parsed.fileNames) {
          const id = sourceId(file)
          const owner = owners.get(id)
          if (owner && owner !== ref) {
            unsupported(
              file,
              'Multiple referenced configurations own the same source in ' + fs.display(path) + '.',
            )
          }
          owners.set(id, ref)
        }
      }
    }
    if (failed) return undefined

    const ignoreCase = !system.useCaseSensitiveFileNames
    for (const config of configs.values()) {
      const { parsed } = config
      const emit = !parsed.options.noEmit
      const declarations =
        redirected.has(config) || (emit && (parsed.options.composite || parsed.options.declaration))
      let commonDirectory: string | undefined
      for (const file of parsed.fileNames) {
        if (isDeclarationFileName(file) || /\.json$/i.test(file)) continue
        if (declarations) {
          const output = getOutputDeclarationFileName(
            file,
            parsed,
            ignoreCase,
            () => (commonDirectory ??= getCommonSourceDirectoryOfConfig(parsed, ignoreCase)),
          )
          addOutput(output, file)
        }
        if (emit) {
          for (const emitted of ts.getOutputFileNames(parsed, file, ignoreCase)) {
            if (/\.[cm]?jsx?$/i.test(emitted)) addOutput(emitted, file)
          }
        }
      }
    }
  }
  if (failed) return undefined

  function addOutput(output: string, source: string) {
    const id = fs.canonical(output)
    const origin = sourceId(source)
    if (id === origin) return
    if (!fs.inside(fs.absolute(output))) {
      unsupported(output, 'A referenced project output path leaves the captured workspace.')
      return
    }
    const previous = outputs.get(id)
    if (previous !== undefined && previous !== origin) {
      unsupported(output, 'TypeScript project outputs at the same path have different original sources.')
    }
    outputs.set(id, origin)
  }

  function sourceId(file: string) {
    let id = identities.get(file)
    if (id === undefined) {
      id = fs.canonical(system.realpath?.(file) ?? file)
      identities.set(file, id)
    }
    return id
  }

  // Like ProjectService, share syntax trees for compatible compiler settings.
  // The snapshot fixes each file's text and script version. TS 5.9.3 also
  // caches implicit imports on SourceFile based on effective isolatedModules,
  // which its document registry key omits.
  const registries = new Map<boolean, ts.DocumentRegistry>()
  function open(config: ProjectConfig, overlay?: ReadonlyMap<string, string>) {
    const { parsed } = config
    const options = multiProject ? parsed.options : { ...parsed.options, noEmit: true }
    const isolated = Boolean(options.isolatedModules || options.verbatimModuleSyntax)
    // Speculative text must never reuse the original snapshot's syntax trees.
    let registry = overlay ? undefined : registries.get(isolated)
    if (!registry) {
      registry = ts.createDocumentRegistry(system.useCaseSensitiveFileNames, system.getCurrentDirectory())
      if (!overlay) registries.set(isolated, registry)
    }
    fs.prefetch(parsed.fileNames)
    const host: ts.LanguageServiceHost & { useSourceOfProjectReferenceRedirect(): boolean } = {
      ...system,
      useCaseSensitiveFileNames: () => system.useCaseSensitiveFileNames,
      getCompilationSettings: () => options,
      getProjectVersion: () => '0',
      getProjectReferences: () => parsed.projectReferences,
      getParsedCommandLine: (file) => configs.get(fs.canonical(file))?.parsed,
      useSourceOfProjectReferenceRedirect: () => true,
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: () => '0',
      getScriptSnapshot(file) {
        const path = overlay && fs.snapshotSourceName(file)
        const text = (path === undefined ? undefined : overlay?.get(path)) ?? system.readFile(file)
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
      },
      getDefaultLibFileName: (settings) =>
        posix.join(posix.dirname(system.getExecutingFilePath()), ts.getDefaultLibFileName(settings)),
    }
    return ts.createLanguageService(host, registry)
  }

  function validateContainer({ path, parsed, references }: ProjectConfig) {
    const host = ts.createIncrementalCompilerHost(parsed.options, system)
    const directReferences = new Map(
      references.map((reference) => [
        fs.canonical(reference.path),
        { ...reference.parsed, fileNames: [], projectReferences: undefined },
      ]),
    )
    host.getParsedCommandLine = (file) => directReferences.get(fs.canonical(file))

    // With no roots the compiler validates options and direct reference
    // metadata. Each descendant is validated separately with its own config.
    const program = ts.createProgram({
      rootNames: [],
      options: parsed.options,
      projectReferences: parsed.projectReferences,
      host,
    })
    reportErrors(program.getOptionsDiagnostics(), fs.display(path))
  }

  function inspect(
    config: ProjectConfig,
    service: ts.LanguageService,
    {
      overlay,
      requireUniqueSources = false,
    }: {
      overlay?: ReadonlyMap<string, string>
      requireUniqueSources?: boolean
    } = {},
  ) {
    const name = fs.display(config.path)
    function block(file: string, message: string, code: TypeScriptCheckIssue['code'] = 'input') {
      reportIssue({ code, file, message })
      return undefined
    }

    const program = service.getProgram() as ReferenceProgram | undefined
    if (!program) return block(name, 'The TypeScript language service did not load the project.', 'worker')
    const errors = [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ].filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    if (errors.length) {
      reportErrors(errors, name)
      return undefined
    }
    if (program.getFileProcessingDiagnostics()?.length) {
      return block(name, 'TypeScript reported errors while loading the project inputs.')
    }

    const sources = new Map<string, string[]>()
    for (const source of program.getSourceFiles()) {
      const id = sourceId(source.fileName)
      const path = fs.snapshotSourceName(source.fileName)
      const packageRedirect = (
        source as ts.SourceFile & {
          redirectInfo?: { redirectTarget: ts.SourceFile }
        }
      ).redirectInfo?.redirectTarget
      if (
        (multiProject || requireUniqueSources) &&
        packageRedirect &&
        id !== sourceId(packageRedirect.fileName) &&
        (path !== undefined || fs.snapshotSourceName(packageRedirect.fileName) !== undefined)
      ) {
        return block(
          path ?? fs.display(source.fileName),
          'TypeScript unified distinct package sources that include a snapshot file.',
          'unsupported',
        )
      }
      if (outputs.has(id)) {
        return block(
          path ?? fs.display(source.fileName),
          'A TypeScript project output was loaded without a redirect to its original snapshot source.',
          'unsupported',
        )
      }
      if (path !== undefined && (overlay?.get(path) ?? system.readFile(fs.absolute(path))) !== source.text) {
        return block(path, 'TypeScript substituted different text for a snapshot source file.', 'unsupported')
      }
      const copies = sources.get(id)
      if (copies) {
        if (
          (multiProject || requireUniqueSources) &&
          (path !== undefined || copies.some((file) => fs.snapshotSourceName(file) !== undefined))
        ) {
          return block(
            path ?? fs.display(source.fileName),
            'One TypeScript program loaded the same snapshot source with multiple compiler identities.',
            'unsupported',
          )
        }
        copies.push(source.fileName)
      } else sources.set(id, [source.fileName])

      // Check resolution even when checkJs or a comment suppresses diagnostics.
      // Ambient module declarations can satisfy imports without a resolved file.
      const imports = (source as ts.SourceFile & { imports?: readonly ts.StringLiteralLike[] }).imports
      for (const specifier of imports ?? []) {
        const resolved = program.getResolvedModuleFromModuleSpecifier(specifier, source)?.resolvedModule
        if (!resolved && !program.getTypeChecker().getSymbolAtLocation(specifier)) {
          return block(path ?? name, 'The TypeScript program contains an unresolved module reference.')
        }
        if (!resolved) continue
        const target = program.getSourceFile(resolved.resolvedFileName)
        const original = outputs.get(sourceId(resolved.resolvedFileName))
        if (
          original &&
          (!target || sourceId(target.fileName) !== original || !fs.snapshotSourceName(target.fileName))
        ) {
          return block(
            path ?? name,
            'The TypeScript program cannot map a resolved project output to its original snapshot source.',
            'unsupported',
          )
        }
        if (!target && program.getCompilerOptionsForFile(source).noResolve) {
          return block(
            path ?? name,
            'The effective config omits resolved module inputs with noResolve.',
            'unsupported',
          )
        }
      }
    }
    return { program, sources }
  }

  return { configs: [...configs.values()], multiProject, open, inspect, sourceId, validateContainer }
}
