import ts from 'typescript'
import { editorPosition, positionInLine } from './editor-positions.ts'
import type { snapshotSystem } from './filesystem.ts'
import type { TypeScriptCheckIssue, TypeScriptReferenceLocation } from './index.ts'
import type { ReferenceProject } from './reference-graph.ts'
import type { ReferenceQuery } from './worker.ts'

// The pinned service exposes these compiler helpers at runtime. In particular,
// findReferences only sets isDefinition when the query starts on a declaration.
const { getTouchingPropertyName, FindAllReferences, GoToDefinition } = ts as typeof ts & {
  getTouchingPropertyName(file: ts.SourceFile, position: number): ts.Node
  FindAllReferences: { isDeclarationOfSymbol(node: ts.Node, symbol: ts.Symbol | undefined): boolean }
  GoToDefinition: {
    getReferenceAtPosition(
      file: ts.SourceFile,
      position: number,
      program: ts.Program,
    ):
      | {
          file?: ts.SourceFile
        }
      | undefined
  }
}

export function findReferences(
  fs: ReturnType<typeof snapshotSystem>,
  projects: ReferenceProject[],
  { sourceId, multiProject }: { sourceId: (file: string) => string; multiProject: boolean },
  query: ReferenceQuery,
  reportIssue: (issue: TypeScriptCheckIssue) => void,
): TypeScriptReferenceLocation[] {
  function blocked(file: string, message: string, code: TypeScriptCheckIssue['code'] = 'input') {
    reportIssue({ code, file, message })
    return []
  }
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(query.file)) {
    return blocked(query.file, 'Select a TypeScript or JavaScript source file.', 'unsupported')
  }

  type Binding = readonly (readonly string[])[]
  type Anchor = { file: string; offset: number; binding: Binding; module: boolean }
  type Work = { queryFile?: string; anchors: Map<string, Anchor> }
  type QuerySite = { file: ts.SourceFile; offset: number }
  const bySource = new Map<string, { project: ReferenceProject; file: string }[]>()
  for (const project of projects) {
    for (const [id, copies] of project.sources) {
      const entries = bySource.get(id) ?? []
      for (const file of copies) entries.push({ project, file })
      bySource.set(id, entries)
    }
  }

  function symbolAt(program: ts.Program, file: ts.SourceFile, offset: number) {
    const node = getTouchingPropertyName(file, offset)
    const referenced =
      multiProject && ts.isSourceFile(node)
        ? GoToDefinition.getReferenceAtPosition(file, offset, program)?.file
        : undefined
    return program.getTypeChecker().getSymbolAtLocation(referenced ?? node)
  }

  // Carry only declaration positions between programs. Alias targets are
  // resolved by the current checker, including when two configs share an AST.
  const declarationKeys = new WeakMap<ts.Symbol, string[]>()
  function bindingOf(checker: ts.TypeChecker, symbol: ts.Symbol | undefined): Binding | undefined {
    if (!symbol) return undefined
    const chain: string[][] = []
    const seen = new Set<ts.Symbol>()
    while (!seen.has(symbol)) {
      seen.add(symbol)
      let keys = declarationKeys.get(symbol)
      if (!keys) {
        keys = (symbol.declarations ?? [])
          .map((declaration) =>
            JSON.stringify([
              sourceId(declaration.getSourceFile().fileName),
              declaration.pos,
              declaration.end,
              declaration.kind,
            ]),
          )
          .sort()
        declarationKeys.set(symbol, keys)
      }
      chain.push(keys)
      if (!(symbol.flags & ts.SymbolFlags.Alias)) return chain
      symbol = checker.getImmediateAliasedSymbol(symbol) ?? checker.getAliasedSymbol(symbol)
    }
    return undefined
  }

  function sameBinding(left: Binding, right: Binding | undefined) {
    return (
      right !== undefined &&
      left.length === right.length &&
      left.every((keys, i) => keys.some((key) => right[i]!.includes(key)))
    )
  }

  const pending = new Map<ReferenceProject, Work>()
  for (const { project, file } of bySource.get(sourceId(query.file)) ?? []) {
    if (fs.snapshotSourceName(file) === query.file)
      pending.set(project, { queryFile: file, anchors: new Map() })
  }
  if (!pending.size) {
    return blocked(query.file, 'The query file is unavailable in the selected TypeScript program.')
  }

  function queryAtAnchor(
    service: ts.LanguageService,
    program: ts.Program,
    anchor: Anchor,
  ): QuerySite | 'unsupported' | undefined {
    const file = program.getSourceFile(anchor.file)
    if (!file) throw new Error('A previously analyzed TypeScript source was unavailable: ' + anchor.file)
    const checker = program.getTypeChecker()
    if (!anchor.module) {
      const bound = bindingOf(checker, symbolAt(program, file, anchor.offset))
      return sameBinding(anchor.binding, bound) ? { file, offset: anchor.offset } : undefined
    }
    const imported = bindingOf(checker, checker.getSymbolAtLocation(file))
    if (!imported || !sameBinding(anchor.binding, imported)) return undefined
    // A source module's definition spans the whole file. Let TypeScript find
    // an import or reference directive that can query that symbol in context.
    const entries = service.getFileReferences(file.fileName)
    for (const entry of entries) {
      const importing = program.getSourceFile(entry.fileName)
      if (!importing) continue
      const offset = entry.textSpan.start
      if (sameBinding(imported, bindingOf(checker, symbolAt(program, importing, offset)))) {
        return { file: importing, offset }
      }
    }
    if (entries.some((entry) => program.getSourceFile(entry.fileName) !== file)) return 'unsupported'
  }

  const locations = new Map<string, TypeScriptReferenceLocation>()
  const declarations = new Set<string>()
  const searched = new Set<ReferenceProject>()
  let primary: { binding: Binding | undefined } | undefined
  let previous: ts.LanguageService | undefined
  try {
    while (pending.size) {
      const [project, work] = pending.entries().next().value!
      pending.delete(project)
      const service = project.open()
      const predecessor = previous
      previous = service
      let program: ts.Program | undefined
      try {
        program = service.getProgram()
      } finally {
        predecessor?.dispose()
      }
      if (!program)
        return blocked(query.file, 'A previously analyzed TypeScript project was unavailable.', 'worker')
      const checker = program.getTypeChecker()
      let site: QuerySite | undefined
      if (work.queryFile !== undefined) {
        const file = program.getSourceFile(multiProject ? work.queryFile : fs.absolute(query.file))
        if (!file || fs.snapshotSourceName(file.fileName) !== query.file) {
          return blocked(query.file, 'The query file is unavailable in the selected TypeScript program.')
        }
        const offset = positionInLine(file, query.line, query.column)
        if (offset === undefined) {
          return blocked(query.file, 'The query line or column is outside the decoded source text.')
        }
        const symbol = symbolAt(program, file, offset)
        if (
          symbol &&
          symbol.flags & ts.SymbolFlags.Alias &&
          checker.isUnknownSymbol(checker.getAliasedSymbol(symbol))
        ) {
          return blocked(query.file, 'TypeScript could not resolve the selected alias to a symbol.')
        }
        const binding = bindingOf(checker, symbol)
        if (primary !== undefined) {
          if ((primary.binding || binding) && (!primary.binding || !sameBinding(primary.binding, binding))) {
            return blocked(
              query.file,
              'The selected position has different symbol bindings across TypeScript projects.',
              'unsupported',
            )
          }
        } else {
          primary = { binding }
        }
        searched.add(project)
        if (symbol) site = { file, offset }
      } else {
        for (const anchor of work.anchors.values()) {
          const mapped = queryAtAnchor(service, program, anchor)
          if (mapped === 'unsupported') {
            return blocked(
              fs.display(anchor.file),
              'TypeScript found cross-project module references without a queryable source position.',
              'unsupported',
            )
          }
          site = mapped
          if (site) break
        }
      }
      if (!site) continue
      searched.add(project)

      // Propagate only TypeScript's semantic reference groups. Going directly
      // to the ultimate definition would broaden a query on a local alias.
      function enqueue(span: ts.DocumentSpan, definition = false) {
        const source = program!.getSourceFile(span.fileName)
        if (!source) return
        const candidates = bySource.get(sourceId(source.fileName))
        if (!candidates || candidates.length < 2) return
        const offset = span.textSpan.start
        const moduleSymbol =
          definition && offset === source.getStart() && offset + span.textSpan.length === source.end
            ? checker.getSymbolAtLocation(source)
            : undefined
        const symbol = moduleSymbol ?? symbolAt(program!, source, offset)
        const binding = bindingOf(checker, symbol)
        if (!binding) return
        for (const candidate of candidates) {
          if (searched.has(candidate.project)) continue
          let next = pending.get(candidate.project)
          if (next?.queryFile !== undefined) continue
          if (!next) {
            next = { anchors: new Map() }
            pending.set(candidate.project, next)
          }
          const anchor = { file: candidate.file, offset, binding, module: moduleSymbol !== undefined }
          next.anchors.set(JSON.stringify(anchor), anchor)
        }
      }

      const groups = service.findReferences(site.file.fileName, site.offset) ?? []
      for (const group of groups) enqueue(group.definition, true)
      for (const group of groups) {
        for (const hit of group.references) {
          enqueue(hit)
          const path = fs.snapshotSourceName(hit.fileName)
          if (path === undefined) continue
          const source = program.getSourceFile(hit.fileName)
          const { start, length } = hit.textSpan
          const end = start + length
          if (!source || start < 0 || length <= 0 || end > source.text.length) {
            return blocked(path, 'TypeScript returned a span outside the analyzed snapshot source.', 'worker')
          }
          const key = JSON.stringify([path, start, end])
          if (!query.includeDeclaration) {
            const node = getTouchingPropertyName(source, start)
            if (
              hit.isDefinition ||
              FindAllReferences.isDeclarationOfSymbol(node, checker.getSymbolAtLocation(node))
            ) {
              declarations.add(key)
            }
          }
          if (locations.has(key)) continue
          const from = editorPosition(source, start)
          const to = editorPosition(source, end)
          locations.set(key, {
            path,
            line: from.line + 1,
            column: from.character + 1,
            endLine: to.line + 1,
            endColumn: to.character + 1,
          })
        }
      }
    }
  } finally {
    previous?.dispose()
  }
  return [...locations]
    .filter(([key]) => !declarations.has(key))
    .map(([, location]) => location)
    .sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1
      return a.line - b.line || a.column - b.column || a.endLine - b.endLine || a.endColumn - b.endColumn
    })
}
