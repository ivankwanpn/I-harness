import ts from 'typescript'

const LEGACY_PREFIX = '@i-harness/'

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

function staticString(node, resolveIdentifier) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return staticString(node.expression, resolveIdentifier)
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text
    for (const span of node.templateSpans) {
      const part = staticString(span.expression, resolveIdentifier)
      if (part === undefined) return undefined
      value += part + span.literal.text
    }
    return value
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticString(node.left, resolveIdentifier)
    const right = staticString(node.right, resolveIdentifier)
    return left === undefined || right === undefined ? undefined : left + right
  }
  if (ts.isIdentifier(node) && resolveIdentifier) return resolveIdentifier(node.text)
  return undefined
}

function staticFragments(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return staticFragments(node.expression)
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text
    for (const span of node.templateSpans) value += span.literal.text
    return value
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return staticFragments(node.left) + staticFragments(node.right)
  return ''
}

function bindingNames(node, names = []) {
  if (ts.isIdentifier(node)) names.push(node.text)
  else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const element of node.elements)
      if (ts.isBindingElement(element)) bindingNames(element.name, names)
  }
  return names
}

function unwrapExpression(node) {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAwaitExpression(node)
  )
    node = node.expression
  return node
}

/**
 * Find runtime coupling that is not visible as a literal module specifier:
 * constructed @i-harness/ references, runtime load(...) calls, and references
 * to the legacy protocolAdapters/runtimeEntries surface.
 */
export function moduleCoupling(filename, text, legacyEntries = []) {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true)
  const entryIds = legacyEntries instanceof Set ? legacyEntries : new Set(legacyEntries)
  const legacyReferences = []
  const computedLoads = []
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
  const surfaceAlias = new Map([
    ['protocolAdapters', 'protocolAdapters'],
    ['runtimeEntries', 'runtimeEntries'],
  ])
  const initializers = new Map()
  const loaderNames = new Set(['load'])

  function visitCollect(node) {
    if (ts.isImportDeclaration(node) && node.importClause) {
      const bindings = node.importClause.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text
          if (surfaceAlias.has(imported) && surfaceAlias.get(imported) === imported)
            surfaceAlias.set(element.name.text, imported)
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const names = bindingNames(node.name)
      for (const name of names) {
        if (!initializers.has(name)) initializers.set(name, [])
        initializers.get(name).push(node.initializer)
      }
      const initializer = unwrapExpression(node.initializer)
      if (
        ts.isCallExpression(initializer) &&
        ((ts.isIdentifier(initializer.expression) && initializer.expression.text === 'openRuntime') ||
          (ts.isPropertyAccessExpression(initializer.expression) &&
            initializer.expression.name.text === 'openRuntime'))
      )
        for (const name of names) loaderNames.add(name)
    }
    ts.forEachChild(node, visitCollect)
  }
  visitCollect(source)

  function resolveConstant(name, seen = new Set()) {
    if (seen.has(name)) return undefined
    const values = initializers.get(name)
    if (!values) return undefined
    const next = new Set(seen)
    next.add(name)
    for (const value of values) {
      const resolved = staticString(value, (identifier) => resolveConstant(identifier, next))
      if (resolved !== undefined) return resolved
    }
    return undefined
  }

  const taintedNames = new Set()
  function isTainted(node, seen = new Set()) {
    if (!node) return false
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isTypeAssertionExpression(node)
    )
      return isTainted(node.expression, seen)
    if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) return isTainted(node.expression, seen)
    if (ts.isIdentifier(node)) {
      const surface = surfaceAlias.get(node.text)
      if (surface === 'protocolAdapters' || surface === 'runtimeEntries') return true
      return taintedNames.has(node.text)
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      return isTainted(node.expression, seen)
    if (ts.isCallExpression(node)) {
      if (node.arguments.some((argument) => isTainted(argument, seen))) return true
      if (ts.isPropertyAccessExpression(node.expression))
        return isTainted(node.expression.expression, seen)
      return false
    }
    if (ts.isConditionalExpression(node))
      return isTainted(node.whenTrue, seen) || isTainted(node.whenFalse, seen)
    if (ts.isBinaryExpression(node)) return isTainted(node.left, seen) || isTainted(node.right, seen)
    if (ts.isArrayLiteralExpression(node)) return node.elements.some((item) => isTainted(item, seen))
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some((property) => {
        if (ts.isShorthandPropertyAssignment(property)) return isTainted(property.name, seen)
        if (ts.isPropertyAssignment(property)) return isTainted(property.initializer, seen)
        if (ts.isSpreadAssignment(property)) return isTainted(property.expression, seen)
        return false
      })
    }
    return false
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const [name, values] of initializers) {
      if (!taintedNames.has(name) && values.some((value) => isTainted(value))) {
        taintedNames.add(name)
        changed = true
      }
    }
  }

  function isDeclarationName(node) {
    const parent = node.parent
    if (!parent) return false
    if (ts.isVariableDeclaration(parent) && parent.name === node) return true
    if (ts.isBindingElement(parent) && parent.name === node) return true
    if (ts.isParameter(parent) && parent.name === node) return true
    if (
      (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent)) &&
      parent.name === node
    )
      return true
    return false
  }

  function isNonReferenceName(node) {
    const parent = node.parent
    if (!parent) return false
    if ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) && parent.name === node)
      return true
    if (
      (ts.isPropertyAssignment(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isMethodSignature(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent)) &&
      parent.name === node
    )
      return true
    return isDeclarationName(node)
  }

  function parentIsPlus(node) {
    return (
      node.parent &&
      ts.isBinaryExpression(node.parent) &&
      node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
    )
  }

  function visit(node) {
    let legacyText
    if (
      !parentIsPlus(node) &&
      (ts.isBinaryExpression(node) || ts.isTemplateExpression(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind !== ts.SyntaxKind.PlusToken) {
        // Other binary operators are not string concatenation.
      } else {
        legacyText = staticString(node) ?? staticFragments(node)
        if (!legacyText.includes(LEGACY_PREFIX)) legacyText = undefined
      }
    }
    if (legacyText !== undefined) {
      legacyReferences.push({
        kind: 'legacy-prefix',
        target: LEGACY_PREFIX,
        line: lineOf(node),
        detail: legacyText.length > 120 ? legacyText.slice(0, 117) + '...' : legacyText,
      })
    }

    if (ts.isIdentifier(node) && !isNonReferenceName(node) && surfaceAlias.has(node.text)) {
      legacyReferences.push({
        kind: 'adapter-surface',
        target: surfaceAlias.get(node.text),
        line: lineOf(node),
        detail: node.text,
      })
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const isLoad =
        (ts.isIdentifier(callee) && loaderNames.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'load')
      if (isLoad && node.arguments.length) {
        const argument = node.arguments[0]
        const literal = staticString(argument, resolveConstant)
        if (literal !== undefined && entryIds.has(literal)) {
          legacyReferences.push({
            kind: 'runtime-load',
            target: literal,
            line: lineOf(node),
            detail: literal,
          })
        } else if (isTainted(argument)) {
          legacyReferences.push({
            kind: 'protocol-adapter-load',
            target: 'protocolAdapters',
            line: lineOf(node),
            detail: argument.getText(source),
          })
        }
      }

      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword
      const requireCall = ts.isIdentifier(callee) && callee.text === 'require'
      if ((dynamicImport || requireCall) && node.arguments.length) {
        const argument = node.arguments[0]
        if (staticString(argument, resolveConstant) === undefined) {
          const fragments = staticFragments(argument)
          computedLoads.push({
            kind: dynamicImport ? 'dynamic-import' : 'require',
            line: lineOf(node),
            expression: argument.getText(source),
            legacy: fragments.includes(LEGACY_PREFIX),
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { legacyReferences, computedLoads }
}
