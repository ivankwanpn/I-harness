import { stripTypeScriptTypes } from 'node:module'
import { parse, type Pattern, type Statement } from 'acorn'

// Parse declarations in the worker. We only synthesize references to parsed
// identifier names. The program and all retained values stay inside QuickJS.
function identifiers(pattern: Pattern, put: (name: string) => void) {
  switch (pattern.type) {
    case 'Identifier': put(pattern.name); break
    case 'AssignmentPattern': identifiers(pattern.left, put); break
    case 'RestElement': identifiers(pattern.argument, put); break
    case 'ObjectPattern':
      for (const field of pattern.properties)
        identifiers(field.type === 'RestElement' ? field.argument : field.value as Pattern, put)
      break
    case 'ArrayPattern':
      for (const item of pattern.elements) if (item) identifiers(item, put)
  }
}

function declarations(body: readonly Statement[]) {
  const names = new Map<string, string>()
  function visit(node: Statement | null | undefined, outer = false): void {
    if (!node) return
    switch (node.type) {
      case 'VariableDeclaration':
        if (outer || node.kind === 'var')
          for (const declaration of node.declarations)
            identifiers(declaration.id, (name) => names.set(name, node.kind))
        break
      case 'ClassDeclaration':
      case 'FunctionDeclaration':
        if (outer && node.id) names.set(node.id.name, 'lexical')
        break
      case 'BlockStatement':
        for (const child of node.body) visit(child)
        break
      case 'ForStatement':
        if (node.init?.type === 'VariableDeclaration') visit(node.init)
        visit(node.body)
        break
      case 'ForOfStatement':
      case 'ForInStatement':
        if (node.left.type === 'VariableDeclaration') visit(node.left)
        visit(node.body)
        break
      case 'LabeledStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': visit(node.body); break
      case 'IfStatement': visit(node.consequent); visit(node.alternate); break
      case 'TryStatement': visit(node.block); visit(node.handler?.body); visit(node.finalizer); break
      case 'SwitchStatement':
        for (const c of node.cases) for (const child of c.consequent) visit(child)
        break
    }
  }
  for (const node of body) visit(node, true)
  return names
}

export function compileScopedProgram(source: string, previous: readonly string[]) {
  const stripped = stripTypeScriptTypes(
    'async function program(tools, inspect, console) {\n"use strict";\n' + source + '\n}',
    { mode: 'strip' },
  )
  const parsed = parse(stripped, { ecmaVersion: 'latest', sourceType: 'script' })
  const fn = parsed.body[0]
  if (parsed.body.length !== 1 || fn?.type !== 'FunctionDeclaration')
    throw SyntaxError('Expected an async function body.')
  const declared = declarations(fn.body.body)
  const names = [...new Set([...previous, ...declared.keys()])]
  if (names.length > 512) throw RangeError('Too many retained PTC bindings. Group related values into objects.')
  const unique = (prefix: string) => {
    while (names.includes(prefix) || stripped.includes(prefix)) prefix += '_'
    return prefix
  }
  const before = unique('__ptcPrevious')
  const expose = unique('__ptcKeep')
  const setup = previous.flatMap((name) => {
    const kind = declared.get(name)
    if (kind && kind !== 'var') return []
    return [(kind === 'var' ? 'var ' : 'let ') + name + ' = ' + before + '[' + JSON.stringify(name) + '];']
  })
  // Register getters before the first statement, including an early return.
  // No previous statement is executed again to recover a variable or function.
  for (const name of names) setup.push(expose + '(' + JSON.stringify(name) + ', () => ' + name + ');')
  const code = [
    '(async function (tools,inspect,console,' + before + ',' + expose + ') {',
    '"use strict";',
    ...setup,
    stripped.slice(fn.body.start + 1, fn.body.end - 1),
    '})',
  ].join('\n')
  return { code, names }
}

// An earlier helper function must call the current SDK. The proxy resolves
// bindings on access, so selecting a deferred tool needs no program replay.
// Only the object reference lives between runs, never a Node callback.
export const scopeDriver = `(function () {
  "use strict";
  const empty = () => Object.create(null);
  let values = empty(), current, output;
  const tools = new Proxy(empty(), {
    get(_, name) { return current[name]; },
    has(_, name) { return Object.prototype.hasOwnProperty.call(current, name); },
    ownKeys() { return Reflect.ownKeys(current); },
    getOwnPropertyDescriptor(_, name) {
      const prop = Object.getOwnPropertyDescriptor(current, name);
      if (prop) return { ...prop, configurable: true };
    },
    set() { return false; }, defineProperty() { return false; }, deleteProperty() { return false; },
    setPrototypeOf() { return false; }, preventExtensions() { return false; },
  });
  const inspect = (...args) => {
    for (const value of args) {
      let snapshot;
      try { snapshot = JSON.stringify(value); } catch {}
      output.push(snapshot === undefined ? String(value) : JSON.parse(snapshot));
    }
  };
  const console = Object.freeze({ log: inspect, info: inspect, warn: inspect, error: inspect });
  return async (execute, sdk) => {
    const getters = empty();
    current = sdk;
    output = [];
    try {
      const value = await execute(tools, inspect, console, values, (name, get) => { getters[name] = get });
      const next = empty();
      for (const name of Object.keys(getters)) {
        try { next[name] = getters[name](); } catch {}
      }
      values = next;
      if (output.length) return output.length === 1 ? output[0] : output;
      return value === undefined ? null : value;
    } finally {
      output = null;
      current = null;
    }
  };
})()`
