import { dirname, resolve } from 'node:path'
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads'
import ts from 'typescript'
import { TYPESCRIPT_VERSION } from './index.ts'
import type {
  TypeScriptCheckIssue,
  TypeScriptCheckReceipt,
  TypeScriptDiagnostic,
  TypeScriptProjectReceipt,
  TypeScriptReferencesOptions,
  TypeScriptReferencesReceipt,
  TypeScriptRenameOptions,
  TypeScriptRenameReceipt,
  TypeScriptRenameWarningCode,
} from './index.ts'
import { snapshotSystem } from './filesystem.ts'
import { findReferences } from './references.ts'
import { planRename, validateRenameName } from './rename.ts'
import { loadReferenceGraph, type ReferenceProject } from './reference-graph.ts'

export type ReferenceQuery = Pick<
  TypeScriptReferencesOptions,
  'file' | 'line' | 'column' | 'includeDeclaration'
>
export type RenameQuery = Pick<TypeScriptRenameOptions, 'file' | 'line' | 'column' | 'newName'>
export type WorkerReceipt = TypeScriptCheckReceipt | TypeScriptReferencesReceipt | TypeScriptRenameReceipt

export interface WorkerInput {
  workspace: string
  project: string
  revision: string
  files: Set<string>
  unsupported: string[]
  readPort: MessagePort
  wake: Int32Array<SharedArrayBuffer>
  references?: ReferenceQuery
  rename?: RenameQuery
}

export type SnapshotReply = { blobs: Map<string, Uint8Array<ArrayBuffer>> } | { error: string }

function readSnapshot(input: WorkerInput, paths: string[]) {
  Atomics.store(input.wake, 0, 0)
  input.readPort.postMessage(paths)
  Atomics.wait(input.wake, 0, 0)
  const reply = receiveMessageOnPort(input.readPort)?.message as SnapshotReply | undefined
  if (!reply) throw new Error('The snapshot channel woke without a reply.')
  if ('error' in reply) throw new Error(reply.error)
  return reply.blobs
}

function analyze(input: WorkerInput): WorkerReceipt {
  if (ts.version !== TYPESCRIPT_VERSION) {
    throw new Error('Expected TypeScript ' + TYPESCRIPT_VERSION + ', loaded ' + ts.version + '.')
  }

  const issues = new Map<string, TypeScriptCheckIssue>()
  const reportIssue = (issue: TypeScriptCheckIssue) => issues.set(JSON.stringify(issue), issue)
  const fs = snapshotSystem(input, (paths) => readSnapshot(input, paths), reportIssue)
  const { system } = fs
  const projectPath = fs.absolute(input.project)
  const configPath = system.directoryExists?.(projectPath)
    ? fs.absolute(projectPath + '/tsconfig.json')
    : projectPath
  const navigation = input.references || input.rename
  const configName = (path: string) =>
    (navigation && fs.isSnapshotFile(path) ? fs.snapshotSourceName(path) : undefined) ?? fs.display(path)
  const config = configName(configPath)
  const checkedFiles = new Set<string>()
  const projects = new Map<string, TypeScriptProjectReceipt>()
  const diagnostics: ts.Diagnostic[] = []
  const reportDiagnostic: ts.DiagnosticReporter = (diagnostic) => diagnostics.push(diagnostic)
  const extendedConfigs = new Map<string, ts.ExtendedConfigCacheEntry>()
  const parsedConfigs = new Map<string, ts.ParsedCommandLine | undefined>()

  function project(file: string) {
    const name = configName(file)
    let receipt = projects.get(name)
    if (!receipt) {
      receipt = { config: name, references: [], checked: false, checkedFiles: 0 }
      projects.set(name, receipt)
    }
    return receipt
  }

  function unsupported(file: string, message: string) {
    reportIssue({ code: 'unsupported', file: fs.display(file), message })
  }

  function parse(file: string, onUnRecoverableConfigFileDiagnostic = reportDiagnostic) {
    const path = fs.absolute(file)
    if (parsedConfigs.has(path)) return parsedConfigs.get(path)
    const receipt = project(path)
    if (!fs.inside(path) || (!fs.isSnapshotFile(path) && system.fileExists(path))) {
      unsupported(path, 'Project configurations must come from the captured workspace.')
      parsedConfigs.set(path, undefined)
      return undefined
    }
    const parsed = ts.getParsedCommandLineOfConfigFile(
      path,
      undefined,
      {
        ...system,
        onUnRecoverableConfigFileDiagnostic,
      },
      extendedConfigs,
    )
    parsedConfigs.set(path, parsed)
    if (!parsed) return undefined

    const { options } = parsed
    if (options.noCheck) unsupported(path, 'The effective config disables semantic checking with noCheck.')
    if (Array.isArray(options.plugins) && options.plugins.length)
      unsupported(path, 'The effective config requests TypeScript language service plugins.')
    const inputPaths = [
      options.baseUrl,
      options.rootDir,
      ...(options.rootDirs ?? []),
      ...(options.typeRoots ?? []),
      ...parsed.fileNames,
    ]
    const pathsBase =
      options.baseUrl ??
      (options.paths && 'pathsBasePath' in options && typeof options.pathsBasePath === 'string'
        ? options.pathsBasePath
        : dirname(path))
    for (const target of Object.values(options.paths ?? {}).flat()) {
      inputPaths.push(resolve(pathsBase, target))
    }
    if (inputPaths.some((value) => value !== undefined && !fs.inside(fs.absolute(value)))) {
      unsupported(path, 'The effective config selects compiler inputs outside the workspace.')
    }

    const references = (parsed.projectReferences ?? []).map((reference) => {
      return project(ts.resolveProjectReferencePath(reference)).config
    })
    receipt.references = navigation ? [...new Set(references)] : references
    return parsed
  }

  function record(program: ts.Program, path: string) {
    if (program.getCompilerOptions().noCheck) return
    const files = new Set<string>()
    for (const file of program.getSourceFiles()) {
      const name = fs.snapshotSourceName(file.fileName)
      if (name !== undefined) {
        files.add(name)
        checkedFiles.add(name)
      }
    }
    const receipt = project(path)
    receipt.checked = true
    receipt.checkedFiles = files.size
  }

  if (navigation) {
    function reportErrors(errors: readonly ts.Diagnostic[], projectConfig: string) {
      for (const error of ts.sortAndDeduplicateDiagnostics(errors)) {
        if (error.category !== ts.DiagnosticCategory.Error) continue
        reportIssue({
          code: 'input',
          file: error.file ? configName(error.file.fileName) : projectConfig,
          message: 'TS' + error.code + ': ' + ts.flattenDiagnosticMessageText(error.messageText, '\n'),
        })
      }
    }

    if (input.rename && !validateRenameName(input.rename.newName)) {
      return {
        status: 'blocked',
        revision: input.revision,
        config,
        compilerVersion: ts.version,
        newName: input.rename.newName,
        edits: [],
        issues: [
          { code: 'input', file: input.rename.file, message: 'Provide a valid TypeScript identifier.' },
        ],
      }
    }
    const graph = loadReferenceGraph(
      fs,
      configPath,
      (path) => parse(path, (diagnostic) => reportErrors([diagnostic], configName(path))),
      reportIssue,
      reportErrors,
    )
    if (!graph && !issues.size) {
      reportIssue({ code: 'input', file: config, message: 'The project configuration could not be parsed.' })
    }
    const programs = new Map<NonNullable<typeof graph>['configs'][number], ReferenceProject>()
    let previous: ts.LanguageService | undefined
    let locations: TypeScriptReferencesReceipt['locations'] = []
    let rename: ReturnType<typeof planRename>
    let baselineErrorCount = 0
    let exportedDeclaration = false
    try {
      if (graph && !issues.size) {
        for (const entry of graph.configs) {
          if (!entry.parsed.fileNames.length) {
            graph.validateContainer(entry)
            if (issues.size) break
            continue
          }
          const service = graph.open(entry)
          const predecessor = previous
          previous = service
          let inspected
          try {
            inspected = graph.inspect(entry, service, { requireUniqueSources: Boolean(input.rename) })
          } finally {
            // Keep the overlapping registry documents alive until the next
            // service acquires them. A full checker is only needed temporarily.
            predecessor?.dispose()
          }
          if (!inspected || issues.size) break
          record(inspected.program, entry.path)
          programs.set(entry, { open: (overlay) => graph.open(entry, overlay), sources: inspected.sources })
        }
        if (!issues.size && input.rename) {
          rename = planRename(fs, [...programs.values()], graph.sourceId, input.rename, reportIssue)
          if (rename && !issues.size) {
            const overlay = rename.overlay
            for (const [entry, original] of programs) {
              const service = graph.open(entry, overlay)
              try {
                const inspected = graph.inspect(entry, service, { overlay, requireUniqueSources: true })
                if (!inspected || issues.size) break
                const verified = rename.verify(inspected.program, original)
                if (verified) {
                  baselineErrorCount += verified.baselineErrorCount
                  exportedDeclaration ||= verified.exportedDeclaration
                }
                if (issues.size) break
              } finally {
                service.dispose()
              }
            }
          }
        } else if (!issues.size && input.references) {
          locations = findReferences(fs, [...programs.values()], graph, input.references, reportIssue)
        }
      }
    } finally {
      previous?.dispose()
    }
    const dependencies = fs.dependencyInventory()
    const receipt = {
      revision: input.revision,
      config,
      compilerVersion: ts.version,
      issues: [...issues.values()],
      dependencies,
    }
    if (input.rename) {
      const renamed = {
        ...receipt,
        newName: input.rename.newName,
        ...(rename && { oldName: rename.oldName }),
      }
      if (issues.size || !rename) return { ...renamed, status: 'blocked', edits: [] }
      const warningCodes: TypeScriptRenameWarningCode[] = []
      if (exportedDeclaration) warningCodes.push('exported-name')
      if (rename.runtimeName) warningCodes.push('runtime-name')
      return {
        ...renamed,
        status: 'completed',
        edits: rename.edits,
        symbolKind: rename.symbolKind,
        ...(exportedDeclaration && { exportedDeclaration: true }),
        warningCodes,
        ...(baselineErrorCount > 0 && { baselineErrorCount }),
        projects: [...projects.values()],
        checkedFiles: checkedFiles.size,
      }
    }
    return issues.size
      ? { ...receipt, status: 'blocked', locations: [] }
      : {
          ...receipt,
          status: 'completed',
          locations,
          projects: [...projects.values()],
          checkedFiles: checkedFiles.size,
        }
  }

  const parsed = parse(configPath)
  if (parsed?.projectReferences?.length) {
    const host = ts.createSolutionBuilderHost(
      system,
      (rootNames, ...args) => {
        if (rootNames) fs.prefetch(rootNames)
        return ts.createEmitAndSemanticDiagnosticsBuilderProgram(rootNames, ...args)
      },
      reportDiagnostic,
    )
    host.getParsedCommandLine = parse
    host.afterProgramEmitAndDiagnostics = (result) => {
      const program = result.getProgram()
      const path = program.getCompilerOptions().configFilePath
      if (typeof path === 'string') record(program, path)
    }
    const exit = ts.createSolutionBuilder(host, [configPath], { force: true }).build()
    if (
      exit !== ts.ExitStatus.Success &&
      !diagnostics.some((d) => d.category === ts.DiagnosticCategory.Error) &&
      !issues.size
    ) {
      throw new Error('The solution builder failed without reporting a TypeScript error.')
    }
  } else if (parsed) {
    fs.prefetch(parsed.fileNames)
    const options = { ...parsed.options, noEmit: true }
    const program = ts.createProgram({
      options,
      rootNames: parsed.fileNames,
      host: ts.createIncrementalCompilerHost(options, system),
      configFileParsingDiagnostics: parsed.errors,
    })
    diagnostics.push(...ts.getPreEmitDiagnostics(program))
    record(program, configPath)
  }

  const normalized = ts.sortAndDeduplicateDiagnostics(diagnostics).map((diagnostic): TypeScriptDiagnostic => {
    const result: TypeScriptDiagnostic = {
      code: diagnostic.code,
      category: ts.DiagnosticCategory[diagnostic.category].toLowerCase() as TypeScriptDiagnostic['category'],
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    }
    if (diagnostic.file) {
      result.file = fs.snapshotSourceName(diagnostic.file.fileName) ?? fs.display(diagnostic.file.fileName)
      if (diagnostic.start !== undefined) {
        const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
        result.line = line + 1
        result.column = character + 1
      }
    }
    return result
  })
  const dependencies = fs.dependencyInventory()
  return {
    status: issues.size ? 'blocked' : 'completed',
    ok: !issues.size && !normalized.some((d) => d.category === 'error'),
    revision: input.revision,
    config,
    compilerVersion: ts.version,
    checkedFiles: checkedFiles.size,
    projects: [...projects.values()],
    diagnostics: normalized,
    issues: [...issues.values()],
    dependencies,
  }
}

if (!parentPort) throw new Error('TypeScript verifier must run in a worker.')
const input = workerData as WorkerInput
parentPort.postMessage('checking')
Atomics.wait(input.wake, 1, 0)
try {
  parentPort.postMessage(analyze(input))
} finally {
  input.readPort.close()
}
