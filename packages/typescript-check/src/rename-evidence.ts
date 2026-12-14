import ts from 'typescript'
import type { SpanEdit } from './rename-bindings.ts'

// TS 5.9.3 uses this predicate to identify names supplied by JavaScript
// to anonymous function, arrow and class initializers during emit.
const { isNamedEvaluation } = ts as typeof ts & { isNamedEvaluation(node: ts.Node): boolean }

export function suppliesRuntimeName(name: ts.Node): boolean {
  const declaration = name.parent
  if (!('name' in declaration) || declaration.name !== name || name.getSourceFile().isDeclarationFile) {
    return false
  }
  const implementation =
    ts.isClassLike(declaration) ||
    (ts.isFunctionLike(declaration) && 'body' in declaration && !!declaration.body) ||
    isNamedEvaluation(declaration)
  return (
    implementation &&
    !ts.findAncestor(
      declaration,
      (node) =>
        ts.canHaveModifiers(node) &&
        !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword),
    )
  )
}

function exportNameStarts(checker: ts.TypeChecker, file: ts.SourceFile, name: string) {
  // getSymbolAtLocation(SourceFile) handles ES modules. The 5.9.3 binder
  // also attaches a module symbol to files it recognizes as CommonJS.
  const bound = file as ts.SourceFile & { commonJsModuleIndicator?: ts.Node; symbol?: ts.Symbol }
  const module = checker.getSymbolAtLocation(file) ?? (bound.commonJsModuleIndicator && bound.symbol)
  const starts = new Set<number>()
  if (!module || !(module.flags & ts.SymbolFlags.Module)) return starts
  const exported = checker.getExportsOfModule(module).find((member) => member.getName() === name)
  // Inspect the export's own declarations. Following an alias to its target
  // would attribute an imported class's visibility to a local alias rename.
  for (const declaration of exported?.declarations ?? []) {
    if (declaration.getSourceFile() !== file) continue
    const key = ts.getNameOfDeclaration(declaration)
    if (key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === name) {
      starts.add(key.getStart(file) + Number(ts.isStringLiteralLike(key)))
    }
  }
  return starts
}

export function changesNamedExport(
  original: ts.Program,
  revised: ts.Program,
  edits: ReadonlyMap<string, readonly (SpanEdit & { prefix: string })[]>,
  snapshotName: (file: string) => string | undefined,
  oldName: string,
  newName: string,
) {
  for (const file of original.getSourceFiles()) {
    const path = snapshotName(file.fileName)
    const spans = path === undefined ? undefined : edits.get(path)
    if (!spans) continue
    const before = exportNameStarts(original.getTypeChecker(), file, oldName)
    const next = revised.getSourceFile(file.fileName)
    if (!before.size || !next) continue
    const after = exportNameStarts(revised.getTypeChecker(), next, newName)
    if (!after.size) continue
    let delta = 0
    for (const edit of spans) {
      // In an expanded export specifier the replacement may be on either
      // side of "as". Only the actual exported name in the overlay counts.
      if (before.has(edit.start) && after.has(edit.start + delta + edit.prefix.length)) return true
      delta += edit.newText.length - edit.oldText.length
    }
  }
  return false
}
