import ts from 'typescript'

function isTypeOnly(node) {
  if (ts.isImportTypeNode(node)) return true
  if (ts.isImportEqualsDeclaration(node)) return node.isTypeOnly
  if (ts.isExportDeclaration(node) && node.isTypeOnly) return true
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause
    if (!clause) return false
    if (clause.isTypeOnly) return true
    const group = clause.namedBindings
    return Boolean(!clause.name && group && ts.isNamedImports(group) && group.elements.length && group.elements.every(item => item.isTypeOnly))
  }
  const group = ts.isExportDeclaration(node) && node.exportClause
  return Boolean(group && ts.isNamedExports(group) && group.elements.length && group.elements.every(item => item.isTypeOnly))
}

/** Computed loads are reported with an undefined specifier. */
export function moduleImports(filename, text) {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true)
  const imports = []
  function visit(node) {
    let target
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) target = node.moduleSpecifier
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) target = node.moduleReference.expression
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) target = node.argument.literal
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === 'require')) target = node.arguments[0]
    if (target) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      imports.push({ specifier: ts.isStringLiteralLike(target) ? target.text : undefined, typeOnly: isTypeOnly(node), line: line + 1 })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return imports
}
