import ts from 'typescript'
import type { snapshotSystem } from './filesystem.ts'
import type { TypeScriptCheckIssue } from './index.ts'
import type { SpanEdit } from './rename-bindings.ts'

function overlaps(start: number, end: number, otherStart: number, otherEnd: number) {
  // Treat a point diagnostic on the first character of an edit as overlapping.
  return start < otherEnd && (start === end ? start >= otherStart : otherStart < end)
}

function messageKey(message: string | ts.DiagnosticMessageChain): unknown {
  if (typeof message === 'string') return message
  return [message.code, message.category, message.messageText, (message.next ?? []).map(messageKey)]
}

function obscuresBinding(
  program: ts.Program,
  file: ts.SourceFile,
  start: number,
  end: number,
  names: ReadonlySet<string>,
) {
  const checker = program.getTypeChecker()
  function visit(node: ts.Node): true | undefined {
    if (!ts.isSourceFile(node) && !overlaps(start, end, node.getStart(file), node.end)) return undefined
    const argument = ts.isCallExpression(node) ? node.arguments[0] : undefined
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      (ts.isCallExpression(node) &&
        argument !== undefined &&
        ts.isStringLiteralLike(argument) &&
        overlaps(start, end, argument.getStart(file), argument.end) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')))
    ) {
      return true
    }
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const symbol = checker.getSymbolAtLocation(node)
      if (
        !symbol?.declarations?.length ||
        ((symbol.flags & ts.SymbolFlags.Alias) !== 0 &&
          checker.isUnknownSymbol(checker.getAliasedSymbol(symbol)))
      ) {
        return true
      }
    }
    return ts.forEachChild(node, visit)
  }
  return visit(file) === true
}

export function verifyRenameDiagnostics(
  fs: ReturnType<typeof snapshotSystem>,
  original: ts.Program,
  revised: ts.Program,
  edits: ReadonlyMap<string, readonly SpanEdit[]>,
  oldName: string,
  newName: string,
): { baselineErrorCount: number } | { issue: TypeScriptCheckIssue } {
  const names = new Set([oldName, newName])
  const baseline = new Map<string, number>()
  let baselineErrorCount = 0

  function normalize(
    diagnostic: ts.Diagnostic,
    program: ts.Program,
    before: boolean,
  ): { key: string } | { issue: TypeScriptCheckIssue } {
    function location(part: ts.DiagnosticRelatedInformation) {
      const { file, start, length } = part
      const path = file && fs.snapshotSourceName(file.fileName)
      if (
        !file ||
        path === undefined ||
        program.getSourceFile(file.fileName) !== file ||
        start === undefined ||
        length === undefined ||
        start < 0 ||
        length < 0 ||
        start + length > file.text.length
      ) {
        return { reason: 'cannot be attributed to a captured source span' }
      }

      const end = start + length
      let delta = 0
      if (before) {
        // Project the original span into the proposed text. A span touching
        // rewritten text has no equivalent span for diagnostic matching.
        for (const edit of edits.get(path) ?? []) {
          if (overlaps(start, end, edit.start, edit.end)) {
            return { reason: 'overlaps a rename edit' }
          }
          if (edit.end > start) break
          delta += edit.newText.length - (edit.end - edit.start)
        }
        if (obscuresBinding(program, file, start, end, names)) {
          return { reason: 'affects a module link or an unresolved binding of the old or new name' }
        }
      }
      return {
        key: JSON.stringify([
          path,
          start + delta,
          end + delta,
          part.code,
          part.category,
          messageKey(part.messageText),
        ]),
      }
    }

    function blocked(reason: string, part: ts.DiagnosticRelatedInformation): { issue: TypeScriptCheckIssue } {
      const file = part.file ?? diagnostic.file
      const description = before ? 'Existing error ' : 'Proposed rename introduces '
      const context = before ? ' (' + reason + ')' : ''
      return {
        issue: {
          code: 'input',
          ...(file && { file: fs.snapshotSourceName(file.fileName) ?? fs.display(file.fileName) }),
          message:
            description +
            'TS' +
            diagnostic.code +
            context +
            ': ' +
            ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        },
      }
    }

    const primary = location(diagnostic)
    if (primary.reason !== undefined) return blocked(primary.reason, diagnostic)
    const related: string[] = []
    for (const information of diagnostic.relatedInformation ?? []) {
      const entry = location(information)
      if (entry.reason !== undefined) return blocked('related information ' + entry.reason, information)
      related.push(entry.key)
    }
    const key = JSON.stringify([primary.key, related.sort()])
    if (!before && !baseline.get(key)) return blocked('', diagnostic)
    return { key }
  }

  for (const error of original.getSemanticDiagnostics()) {
    if (error.category !== ts.DiagnosticCategory.Error) continue
    const entry = normalize(error, original, true)
    if ('issue' in entry) return entry
    baseline.set(entry.key, (baseline.get(entry.key) ?? 0) + 1)
    baselineErrorCount++
  }
  for (const error of revised.getSemanticDiagnostics()) {
    if (error.category !== ts.DiagnosticCategory.Error) continue
    const entry = normalize(error, revised, false)
    if ('issue' in entry) return entry
    baseline.set(entry.key, baseline.get(entry.key)! - 1)
  }
  return { baselineErrorCount }
}
