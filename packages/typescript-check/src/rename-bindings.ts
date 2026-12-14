import ts from 'typescript'
import type { snapshotSystem } from './filesystem.ts'

export interface SpanEdit {
  path: string
  start: number
  end: number
  oldText: string
  newText: string
}

const { isArrayLiteralOrObjectLiteralDestructuringPattern } = ts as typeof ts & {
  isArrayLiteralOrObjectLiteralDestructuringPattern(node: ts.Node): boolean
}

// Every token introduced by expanding a shorthand belongs to the original
// name span. Positions after an edit are translated back into the snapshot.
function originalOffsets(edits: readonly SpanEdit[]) {
  let delta = 0
  const ranges = edits.map((edit) => {
    const start = edit.start + delta
    const end = start + edit.newText.length
    delta += edit.newText.length - (edit.end - edit.start)
    return { edit, start, end, delta }
  })
  return (position: number) => {
    let low = 0
    let high = ranges.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (ranges[middle]!.start <= position) low = middle + 1
      else high = middle
    }
    const range = ranges[low - 1]
    if (!range) return position
    return position < range.end ? range.edit.start : position - range.delta
  }
}

function symbolsAt(checker: ts.TypeChecker, node: ts.Identifier | ts.StringLiteralLike) {
  const parent = node.parent
  const symbols = [checker.getSymbolAtLocation(node)]
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    symbols.push(checker.getShorthandAssignmentValueSymbol(parent))
  }
  if (ts.isExportSpecifier(parent) && !parent.propertyName) {
    symbols.push(checker.getExportSpecifierLocalTargetSymbol(parent))
  }
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)) {
    if (
      parent.propertyName === node ||
      (!parent.propertyName && parent.name === node && !parent.dotDotDotToken)
    ) {
      symbols.push(checker.getPropertyOfType(checker.getTypeAtLocation(parent.parent), node.text))
    }
  }
  if (
    (ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === node &&
    ts.isObjectLiteralExpression(parent.parent)
  ) {
    const object = parent.parent
    const context = checker.getContextualType(object)
    if (context) symbols.push(checker.getPropertyOfType(context, node.text))
    if (ts.isIdentifier(node) && isArrayLiteralOrObjectLiteralDestructuringPattern(object)) {
      symbols.push(checker.getPropertySymbolOfDestructuringAssignment(node))
    }
  }
  return symbols
}

function hasErrorReceiver(checker: ts.TypeChecker, node: ts.Node) {
  const parent = node.parent
  if (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
  ) {
    // The pinned compiler uses distinct intrinsic Any types when recovering
    // from a type error. An explicit any receiver is outside this check.
    const type = checker.getTypeAtLocation(parent.expression) as ts.Type & { intrinsicName?: string }
    return (
      (type.flags & ts.TypeFlags.Any) !== 0 &&
      (type.intrinsicName === 'error' ||
        type.intrinsicName === 'unresolved' ||
        type.aliasSymbol !== undefined)
    )
  }
  return false
}

export function verifyRenameBindings(
  fs: ReturnType<typeof snapshotSystem>,
  original: ts.Program,
  revised: ts.Program,
  edits: ReadonlyMap<string, readonly SpanEdit[]>,
  oldName: string,
  newName: string,
  hasBaselineErrors: boolean,
): { file: string; errorRecovery?: true } | undefined {
  const offsets = new Map([...edits].map(([path, spans]) => [path, originalOffsets(spans)]))
  const before = original.getTypeChecker()
  const after = revised.getTypeChecker()
  const nextFiles = new Map(revised.getSourceFiles().map((file) => [file.fileName, file]))

  function collect(
    source: ts.SourceFile,
    path: string,
    checker: ts.TypeChecker,
    speculative: boolean,
    editStarts: ReadonlySet<number>,
  ) {
    const result = new Map<number, Set<string>>()
    let errorRecovery = false
    const offset = speculative ? offsets.get(path) : undefined
    const signatures = new Map<ts.Symbol, Set<string>>()
    function signature(symbol: ts.Symbol) {
      const cached = signatures.get(symbol)
      if (cached) return cached
      const keys = new Set<string>()
      const seen = new Set<ts.Symbol>()
      function visit(current: ts.Symbol) {
        if (seen.has(current)) return
        seen.add(current)
        for (const root of checker.getRootSymbols(current)) {
          if (root !== current) visit(root)
        }
        for (const decl of current.declarations ?? []) {
          const file = decl.getSourceFile()
          const name = fs.snapshotSourceName(file.fileName) ?? fs.canonical(file.fileName)
          const start = decl.getStart(file)
          const mapped = speculative ? (offsets.get(name)?.(start) ?? start) : start
          keys.add(JSON.stringify([name, mapped]))
        }
        if (current.flags & ts.SymbolFlags.Alias) {
          const target = checker.getImmediateAliasedSymbol(current) ?? checker.getAliasedSymbol(current)
          visit(target)
        }
      }
      visit(symbol)
      if (!keys.size) keys.add(JSON.stringify([symbol.getName(), symbol.flags]))
      signatures.set(symbol, keys)
      return keys
    }

    function visit(node: ts.Node) {
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
        const start = node.getStart(source) + Number(ts.isStringLiteralLike(node))
        const mapped = offset?.(start) ?? start
        if (node.text === oldName || node.text === newName || editStarts.has(mapped)) {
          let keys = result.get(mapped)
          if (!keys) result.set(mapped, (keys = new Set()))
          const symbols = symbolsAt(checker, node)
          if (
            !speculative &&
            hasBaselineErrors &&
            !symbols.some((symbol) => symbol?.declarations?.length) &&
            hasErrorReceiver(checker, node)
          ) {
            errorRecovery = true
          }
          for (const symbol of symbols) {
            if (symbol) for (const key of signature(symbol)) keys.add(key)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return { bindings: result, errorRecovery }
  }

  for (const file of original.getSourceFiles()) {
    const name = fs.snapshotSourceName(file.fileName) ?? fs.canonical(file.fileName)
    const next = nextFiles.get(file.fileName)
    if (!next) return { file: fs.display(file.fileName) }
    nextFiles.delete(file.fileName)
    const starts = new Set((edits.get(name) ?? []).map((edit) => edit.start))
    const previous = collect(file, name, before, false, starts)
    if (previous.errorRecovery) return { file: name, errorRecovery: true }
    const updated = collect(next, name, after, true, starts)
    for (const start of starts) {
      if (!previous.bindings.get(start)?.size) return { file: name }
    }
    if (previous.bindings.size !== updated.bindings.size) return { file: name }
    for (const [start, expected] of previous.bindings) {
      const actual = updated.bindings.get(start)
      if (actual?.size !== expected.size || [...expected].some((key) => !actual.has(key))) {
        return { file: name }
      }
    }
  }
  const added = nextFiles.keys().next()
  return added.done ? undefined : { file: fs.display(added.value) }
}
