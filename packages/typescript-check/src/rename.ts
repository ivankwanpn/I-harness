import ts from 'typescript'
import { editorPosition, positionInLine } from './editor-positions.ts'
import type { snapshotSystem } from './filesystem.ts'
import type { TypeScriptCheckIssue, TypeScriptRenameEdit } from './index.ts'
import type { ReferenceProject } from './reference-graph.ts'
import { verifyRenameBindings, type SpanEdit } from './rename-bindings.ts'
import { verifyRenameDiagnostics } from './rename-diagnostics.ts'
import { changesNamedExport, suppliesRuntimeName } from './rename-evidence.ts'
import type { RenameQuery } from './worker.ts'

const compiler = ts as typeof ts & {
  isIdentifierText(text: string, target: ts.ScriptTarget): boolean
  getTouchingPropertyName(file: ts.SourceFile, position: number): ts.Node
  getAdjustedRenameLocation(node: ts.Node): ts.Node
}
const preferences: ts.UserPreferences = {
  allowRenameOfImportPath: false,
  providePrefixAndSuffixTextForRename: true,
}

export function validateRenameName(name: string) {
  if (!compiler.isIdentifierText(name, ts.ScriptTarget.Latest)) return false
  const token = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, name).scan()
  return token < ts.SyntaxKind.FirstReservedWord || token > ts.SyntaxKind.LastReservedWord
}

function nameSpan(node: ts.Node, file: ts.SourceFile) {
  let start = node.getStart(file)
  let end = node.getEnd()
  if (ts.isStringLiteralLike(node)) {
    start++
    end--
  }
  return { start, end }
}

class RenameBlocked extends Error {
  readonly issue: TypeScriptCheckIssue

  constructor(issue: TypeScriptCheckIssue) {
    super(issue.message)
    this.issue = issue
  }
}

function block(file: string, message: string, code: TypeScriptCheckIssue['code'] = 'input'): never {
  throw new RenameBlocked({ code, file, message })
}

interface Site {
  file: string
  offset?: number
  anchor?: CandidateEdit
}

interface CandidateEdit extends SpanEdit {
  prefix: string
  suffix: string
  binding: string
}

function editKey(path: string, start: number) {
  return JSON.stringify([path, start])
}

function sameEdit(a: CandidateEdit, b: CandidateEdit) {
  return (
    a.end === b.end &&
    a.oldText === b.oldText &&
    a.prefix === b.prefix &&
    a.suffix === b.suffix &&
    a.binding === b.binding
  )
}

export function planRename(
  fs: ReturnType<typeof snapshotSystem>,
  projects: ReferenceProject[],
  sourceId: (path: string) => string,
  query: RenameQuery,
  reportIssue: (issue: TypeScriptCheckIssue) => void,
) {
  const { file: queryPath, newName } = query
  try {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(queryPath)) {
      block(queryPath, 'Select a TypeScript or JavaScript source file.', 'unsupported')
    }
    const pending = new Map<ReferenceProject, Map<string, Site>>()
    const observations = new Map(projects.map((project) => [project, new Set<string>()]))
    const attempted = new Map(projects.map((project) => [project, new Set<string>()]))
    const editsByKey = new Map<string, CandidateEdit>()
    const texts = new Map<string, ts.SourceFile>()
    const bySource = new Map<string, { project: ReferenceProject; file: string }[]>()
    let oldName: string | undefined
    let initialBinding: string | undefined
    let symbolKind: ts.ScriptElementKind | undefined
    let runtimeName = false

    for (const project of projects) {
      for (const [id, copies] of project.sources) {
        const entries = bySource.get(id) ?? []
        for (const file of copies) {
          entries.push({ project, file })
          if (fs.snapshotSourceName(file) === queryPath) {
            pending.set(project, new Map([['query', { file }]]))
          }
        }
        bySource.set(id, entries)
      }
    }
    if (!pending.size) block(queryPath, 'The query file is unavailable in the selected TypeScript graph.')

    function enqueue(project: ReferenceProject, key: string, site: Site) {
      if (observations.get(project)!.has(key) || attempted.get(project)!.has(key)) return
      let sites = pending.get(project)
      if (!sites) pending.set(project, (sites = new Map()))
      sites.set(key, site)
    }

    while (pending.size) {
      const [project, sites] = pending.entries().next().value!
      const service = project.open()
      try {
        const program = service.getProgram()
        if (!program) block(queryPath, 'A previously analyzed TypeScript project was unavailable.', 'worker')
        const checker = program.getTypeChecker()
        const observed = observations.get(project)!
        const bindings = new Map<ts.Symbol, string>()
        function bindingOf(symbol: ts.Symbol | undefined) {
          if (!symbol) return ''
          const cached = bindings.get(symbol)
          if (cached !== undefined) return cached
          const chain: string[][] = []
          const seen = new Set<ts.Symbol>()
          let current = symbol
          while (!seen.has(current)) {
            seen.add(current)
            chain.push(
              (current.declarations ?? [])
                .map((decl) =>
                  JSON.stringify([sourceId(decl.getSourceFile().fileName), decl.getStart(), decl.kind]),
                )
                .sort(),
            )
            if (!(current.flags & ts.SymbolFlags.Alias)) break
            current = checker.getImmediateAliasedSymbol(current) ?? checker.getAliasedSymbol(current)
          }
          const binding = JSON.stringify(chain)
          bindings.set(symbol, binding)
          return binding
        }
        for (const [key, site] of sites) {
          if (observed.has(key)) continue
          attempted.get(project)!.add(key)
          const file = program.getSourceFile(site.file)
          if (!file) block(queryPath, 'A previously analyzed TypeScript source was unavailable.', 'worker')
          const offset = site.offset ?? positionInLine(file, query.line, query.column)
          if (offset === undefined)
            block(queryPath, 'The query line or column is outside the decoded source text.')
          const info = service.getRenameInfo(file.fileName, offset, preferences)
          if (!info.canRename || info.fileToRename) {
            if (site.anchor) continue
            block(
              queryPath,
              info.canRename ? 'File or module path renames are unsupported.' : info.localizedErrorMessage,
            )
          }
          const node = compiler.getAdjustedRenameLocation(compiler.getTouchingPropertyName(file, offset))
          if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) {
            if (site.anchor) continue
            block(queryPath, 'Select an identifier or a compiler-bound property name.', 'unsupported')
          }
          const span = nameSpan(node, file)
          const symbol = checker.getSymbolAtLocation(node)
          if (
            !symbol?.declarations?.length ||
            offset < span.start ||
            offset > span.end ||
            span.start !== info.triggerSpan.start ||
            span.end !== span.start + info.triggerSpan.length ||
            (symbol.flags & ts.SymbolFlags.Module) !== 0
          ) {
            if (site.anchor) continue
            block(queryPath, 'The selected span is not a compiler-bound symbol name.', 'unsupported')
          }
          if (!site.anchor) {
            const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
            const declarations = [...symbol.declarations, ...(target.declarations ?? [])]
            if (checker.isUnknownSymbol(target) || !target.declarations?.length) {
              block(queryPath, 'TypeScript could not verify the selected symbol declaration.', 'unsupported')
            }
            if (declarations.some((decl) => !fs.snapshotSourceName(decl.getSourceFile().fileName))) {
              block(
                queryPath,
                'The selected symbol resolves to a declaration outside the snapshot.',
                'dependency',
              )
            }
            const binding = bindingOf(symbol)
            if (oldName !== undefined && (oldName !== node.text || binding !== initialBinding)) {
              block(
                queryPath,
                'The selected position has different symbol bindings across TypeScript projects.',
                'unsupported',
              )
            }
            oldName = node.text
            initialBinding = binding
            symbolKind ??= info.kind
            if (oldName === newName) block(queryPath, 'The replacement name is unchanged.')
          }

          const locations =
            service.findRenameLocations(file.fileName, offset, false, false, preferences) ?? []
          // Shorthand and unaliased specifiers can denote two symbols. Their
          // other role is not a cross-project anchor unless the service
          // independently returns the exact operation at that same position.
          const anchor = site.anchor
          if (anchor) {
            if (bindingOf(symbol) !== anchor.binding) continue
            if (
              !locations.some(
                (hit) =>
                  fs.snapshotSourceName(hit.fileName) === anchor.path &&
                  hit.textSpan.start === anchor.start &&
                  hit.textSpan.length === anchor.end - anchor.start &&
                  (hit.prefixText ?? '') === anchor.prefix &&
                  (hit.suffixText ?? '') === anchor.suffix,
              )
            )
              continue
          }

          let includesTrigger = false
          for (const hit of locations) {
            const path = fs.snapshotSourceName(hit.fileName)
            if (path === undefined)
              block(queryPath, 'The compiler rename includes a location outside the snapshot.', 'dependency')
            const source = program.getSourceFile(hit.fileName)
            const { start, length } = hit.textSpan
            const end = start + length
            if (!source || start < 0 || length <= 0 || end > source.text.length) {
              block(path, 'TypeScript returned a rename span outside the snapshot source.', 'worker')
            }
            const token = compiler.getTouchingPropertyName(source, start)
            const tokenSpan = nameSpan(token, source)
            if (
              (!ts.isIdentifier(token) && !ts.isStringLiteralLike(token)) ||
              tokenSpan.start !== start ||
              tokenSpan.end !== end ||
              token.text !== oldName
            ) {
              block(
                path,
                'TypeScript returned a rename span that could not be verified as a complete name.',
                'unsupported',
              )
            }
            const prefix = hit.prefixText ?? ''
            const suffix = hit.suffixText ?? ''
            if (!prefix && !suffix && !runtimeName) runtimeName = suppliesRuntimeName(token)
            const edit = {
              path,
              start,
              end,
              oldText: source.text.slice(start, end),
              newText: prefix + newName + suffix,
              prefix,
              suffix,
              binding: bindingOf(checker.getSymbolAtLocation(token)),
            }
            const id = editKey(path, start)
            const existing = editsByKey.get(id)
            if (existing && !sameEdit(existing, edit)) {
              block(
                path,
                'TypeScript projects disagreed on the binding or replacement at the same span.',
                'unsupported',
              )
            }
            if (source === file && start === span.start && end === span.end) includesTrigger = true
            observed.add(id)
            if (existing) continue
            editsByKey.set(id, edit)
            texts.set(path, source)
            for (const candidate of bySource.get(sourceId(hit.fileName)) ?? []) {
              enqueue(candidate.project, id, { file: candidate.file, offset: start, anchor: edit })
            }
          }
          if (!includesTrigger)
            block(queryPath, 'TypeScript did not confirm a rename edit at the selected symbol.')
        }
      } finally {
        service.dispose()
      }
      pending.delete(project)
    }

    const perFile = new Map<string, CandidateEdit[]>()
    const edits: TypeScriptRenameEdit[] = []
    for (const edit of [...editsByKey.values()].sort((a, b) =>
      a.path === b.path ? a.start - b.start : a.path < b.path ? -1 : 1,
    )) {
      const { path, start, end, oldText, newText } = edit
      const source = texts.get(path)!
      for (const candidate of bySource.get(sourceId(source.fileName)) ?? []) {
        if (!observations.get(candidate.project)!.has(editKey(path, start))) {
          block(path, 'A project loading this file could not confirm the same rename span.', 'unsupported')
        }
      }
      let spans = perFile.get(path)
      if (!spans) perFile.set(path, (spans = []))
      if (spans.length && spans.at(-1)!.end > start) {
        block(path, 'TypeScript returned overlapping rename spans.', 'unsupported')
      }
      spans.push(edit)
      const from = editorPosition(source, start)
      const to = editorPosition(source, end)
      edits.push({
        path,
        line: from.line + 1,
        column: from.character + 1,
        endLine: to.line + 1,
        endColumn: to.character + 1,
        oldText,
        newText,
      })
    }
    const overlay = new Map<string, string>()
    for (const [path, spans] of perFile) {
      const text = texts.get(path)!.text
      const parts: string[] = []
      let start = 0
      for (const edit of spans) {
        parts.push(text.slice(start, edit.start), edit.newText)
        start = edit.end
      }
      overlay.set(path, parts.join('') + text.slice(start))
    }
    return {
      oldName: oldName!,
      symbolKind: symbolKind!,
      runtimeName,
      edits,
      overlay,
      verify(revised: ts.Program, project: ReferenceProject) {
        const original = project.open()
        try {
          const program = original.getProgram()
          if (!program) block(queryPath, 'The original TypeScript project was unavailable.', 'worker')
          const diagnostics = verifyRenameDiagnostics(fs, program, revised, perFile, oldName!, newName)
          if ('issue' in diagnostics) throw new RenameBlocked(diagnostics.issue)
          const conflict = verifyRenameBindings(
            fs,
            program,
            revised,
            perFile,
            oldName!,
            newName,
            diagnostics.baselineErrorCount > 0,
          )
          if (conflict) {
            block(
              conflict.file,
              conflict.errorRecovery
                ? 'An existing type error leaves a property binding for the old or new name unverifiable.'
                : 'The proposed rename changes a compiler-verified binding or source input.',
            )
          }
          return {
            baselineErrorCount: diagnostics.baselineErrorCount,
            exportedDeclaration: changesNamedExport(
              program,
              revised,
              perFile,
              fs.snapshotSourceName,
              oldName!,
              newName,
            ),
          }
        } catch (error) {
          if (!(error instanceof RenameBlocked)) throw error
          reportIssue(error.issue)
        } finally {
          original.dispose()
        }
      },
    }
  } catch (error) {
    if (!(error instanceof RenameBlocked)) throw error
    reportIssue(error.issue)
    return undefined
  }
}
