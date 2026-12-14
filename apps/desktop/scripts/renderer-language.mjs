import path from 'node:path'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { transform } from 'esbuild'
import { hasLabel } from '@ih-neo/ui-language'

// Source strings are the catalog keys. Only the browser's authored literals are
// eligible. Interpolated values, object keys, comparison operands and user data
// never pass through a dictionary. Do not translate drafts intended for a model.
const verbatim = new Set(['參考已審閱的技能文件'])
function canReplace(node) {
  const p = node.parent
  if (
    ts.isCallExpression(p) &&
    ts.isIdentifier(p.expression) &&
    ['uiText', 'ui', 'hasLabel', 'searchNames'].includes(p.expression.text)
  )
    return false
  if (
    p.name === node ||
    ts.isCaseClause(p) ||
    ts.isElementAccessExpression(p) ||
    ts.isImportDeclaration(p) ||
    ts.isExportDeclaration(p) ||
    ts.isTaggedTemplateExpression(p)
  )
    return false
  if (
    ts.isBinaryExpression(p) &&
    p.operatorToken.kind !== ts.SyntaxKind.PlusToken &&
    p.operatorToken.kind !== ts.SyntaxKind.BarBarToken &&
    p.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken &&
    p.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken &&
    p.operatorToken.kind !== ts.SyntaxKind.EqualsToken
  )
    return false
  return true
}
function displayTable(node, src) {
  if (
    !node ||
    !ts.isVariableDeclaration(node) ||
    !ts.isIdentifier(node.name) ||
    node.parent.declarations.length !== 1
  )
    return false
  const v = node.initializer
  if (!v) return false
  if (ts.isArrayLiteralExpression(v) || ts.isObjectLiteralExpression(v)) return true
  if (!ts.isNewExpression(v) && !ts.isCallExpression(v)) return false
  return ['Map', 'Object.freeze', 'Intl.NumberFormat', 'Intl.DateTimeFormat'].includes(
    v.expression.getText(src),
  )
}
function substitute(source, start, end, edits) {
  let text = '',
    offset = start
  for (const edit of edits) {
    text += source.slice(offset, edit.start) + edit.value
    offset = edit.end
  }
  return text + source.slice(offset, end)
}

// JSX is lowered first so React whitespace, entities, fragments and escaping
// follow the same rules in every language. Retained components use this pass too.
export function localizeSource(code, filename, missing = new Set()) {
  const src = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const result = []
  for (const statement of src.statements) {
    const decl = ts.isVariableStatement(statement) ? statement.declarationList.declarations[0] : undefined
    let refresh = false
    const edits = []
    function visit(node, inFunction = false) {
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        if (!canReplace(node)) return
        const text = node.text
        const isLocale =
          text === 'zh-Hant' && (ts.isNewExpression(node.parent) || ts.isCallExpression(node.parent))
        if (!isLocale) {
          if (!/\p{Script=Han}/u.test(text) || verbatim.has(text.trim())) return
          if (!hasLabel(text)) {
            missing.add(text.trim().replace(/\s+/gu, ' '))
            return
          }
        }
        let start = node.getStart(src),
          end = node.end
        let value = isLocale ? '__neoLocale()' : '__neoUi(' + JSON.stringify(text) + ')'
        if (!ts.isStringLiteralLike(node)) {
          if (ts.isTaggedTemplateExpression(node.parent.parent)) return
          start++
          end -= ts.isTemplateTail(node) ? 1 : 2
          value = '$' + '{' + value + '}'
        }
        edits.push({ start, end, value })
        if (!inFunction) refresh = true
        return
      }
      ts.forEachChild(node, (child) => visit(child, inFunction || ts.isFunctionLike(node)))
    }
    visit(statement)
    if (!edits.length) continue
    if (refresh && displayTable(decl, src)) {
      const name = decl.name.text
      const start = statement.getStart(src)
      const prefix = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : ''
      const body = substitute(code, decl.initializer.getStart(src), decl.initializer.end, edits)
      result.push({
        start,
        end: statement.end,
        value:
          'const __table_' +
          name +
          '=()=>(' +
          body +
          '); ' +
          prefix +
          'let ' +
          name +
          '=__table_' +
          name +
          '(); ' +
          '__refreshLabels(()=>{' +
          name +
          '=__table_' +
          name +
          '()});',
      })
    } else result.push(...edits)
  }
  if (!result.length) return code
  return (
    "import { ui as __neoUi, locale as __neoLocale, refreshLabels as __refreshLabels } from '../src/ui-language.mjs'\n" +
    substitute(code, 0, code.length, result)
  )
}

export function rendererLanguage(app, missing = new Set()) {
  return {
    name: 'neo-renderer-language',
    setup(builder) {
      const root = path.join(app, 'src')
      const retained = path.join(app, 'build', 'retained.mjs')
      builder.onLoad({ filter: /\.(jsx|mjs)$/ }, async ({ path: file }) => {
        if (path.dirname(file) !== root && file !== retained) return
        if (['ui-language.mjs', 'retained-language.mjs', 'usage-export.mjs'].includes(path.basename(file)))
          return
        const source = await readFile(file, 'utf8')
        const js = file.endsWith('.jsx')
          ? (
              await transform(source, {
                loader: 'jsx',
                sourcefile: file,
                jsx: 'automatic',
                target: 'chrome130',
                charset: 'utf8',
              })
            ).code
          : source
        return { contents: localizeSource(js, file, missing), loader: 'js' }
      })
    },
  }
}
