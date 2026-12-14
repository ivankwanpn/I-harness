import { expect, test } from 'vitest'
import { selectTypeScriptProjects } from '../src/project-selection.ts'

test('prefers root standard configs over local configs for replay', () => {
  const file = 'packages/app/src/main.ts'
  const local = 'packages/app/tsconfig.json'
  const files = [local, 'jsconfig.json', 'tsconfig.json', file]

  expect(selectTypeScriptProjects(files, file)).toEqual({
    defaultProject: 'tsconfig.json',
    candidates: ['tsconfig.json', 'jsconfig.json', local],
    basis: 'root',
  })
  expect(selectTypeScriptProjects([local, 'jsconfig.json'], file)).toEqual({
    defaultProject: 'jsconfig.json',
    candidates: ['jsconfig.json', local],
    basis: 'root',
  })
})

test('chooses the nearest ancestor standard config and breaks same-directory ties in favor of TypeScript', () => {
  const file = 'packages/Front End/src/main.js'
  const localJs = 'packages/Front End/jsconfig.json'
  const localTs = 'packages/Front End/tsconfig.json'
  const parentTs = 'packages/tsconfig.json'
  const named = 'packages/Front End/src/tsconfig.client.json'

  expect(selectTypeScriptProjects([parentTs, named, localJs], file)).toEqual({
    defaultProject: localJs,
    candidates: [localJs, parentTs, named],
    basis: 'ancestor',
  })
  expect(selectTypeScriptProjects([localJs, parentTs, localTs], file)).toEqual({
    defaultProject: localTs,
    candidates: [localTs, localJs, parentTs],
    basis: 'ancestor',
  })
})

test.each(['tsconfig.app.test.json', 'jsconfig.web-dev.json'])(
  'defaults to the sole ancestor variant %s',
  (name) => {
    const local = `apps/client/${name}`
    const sibling = `apps/server/${name}`
    const child = 'apps/client/src/fixtures/tsconfig.json'
    expect(selectTypeScriptProjects([sibling, local, child, local], 'apps/client/src/main.ts')).toEqual({
      defaultProject: local,
      candidates: [local, child, sibling],
      basis: 'single',
    })
  },
)

test('counts root variants as ancestor variants and leaves multiple local variants for explicit choice', () => {
  const root = 'tsconfig.base.json'
  const local = 'apps/client/jsconfig.web.json'
  const file = 'apps/client/main.ts'
  expect(selectTypeScriptProjects([root], file)).toEqual({
    defaultProject: root,
    candidates: [root],
    basis: 'single',
  })
  expect(selectTypeScriptProjects([root, local], file)).toEqual({
    defaultProject: null,
    candidates: [local, root],
    basis: 'choice',
  })
})

test('offers sibling and similarly prefixed directory configs for explicit choice', () => {
  const sibling = 'apps/server/tsconfig.json'
  const prefixed = 'apps/client-extra/tsconfig.json'
  const file = 'apps/client/src/main.ts'
  expect(selectTypeScriptProjects([sibling], file)).toEqual({
    defaultProject: null,
    candidates: [sibling],
    basis: 'choice',
  })
  expect(selectTypeScriptProjects([sibling, prefixed], file)).toEqual({
    defaultProject: null,
    candidates: [prefixed, sibling],
    basis: 'choice',
  })
})

test('keeps exact case for directory matching and sorts ties by full path independent of input order', () => {
  const files = [
    'other/tsconfig.json',
    'Apps/client/tsconfig.json',
    'apps/z/tsconfig.json',
    'apps/ä/tsconfig.json',
    'apps/Z/tsconfig.json',
    'apps/Z/tsconfig.json',
  ]
  const expected = {
    defaultProject: null,
    candidates: [files[4], files[2], files[3], files[1], files[0]],
    basis: 'choice',
  }
  function* reversed() {
    yield* files.toReversed()
  }
  expect(selectTypeScriptProjects(files, 'apps/client/main.ts')).toEqual(expected)
  expect(selectTypeScriptProjects(reversed(), 'apps/client/main.ts')).toEqual(expected)
})

test('filters invalid paths, dependency and Git metadata directories, and unrelated names', () => {
  const files = [
    'node_modules/pkg/tsconfig.json',
    'apps/NODE_MODULES/pkg/jsconfig.json',
    'apps/.GiT/tsconfig.json',
    'apps/../tsconfig.json',
    'apps/.. /tsconfig.json',
    'apps/./tsconfig.json',
    'apps//tsconfig.json',
    'apps/tsconfig.json/',
    'C:/apps/tsconfig.json',
    '/apps/tsconfig.json',
    'apps\\nested/tsconfig.json',
    'apps/tsconfig.json\0',
    'apps/tsconfig.json\n',
    'apps/TSConfig.json',
    'apps/jsconfig.JSON',
    'apps/tsconfig..json',
    'apps/jsconfig..app.json',
    'apps/my-tsconfig.json',
    'apps/jsconfig.json.bak',
    'apps/tsconfig.tsbuildinfo',
    'apps/package.json',
  ]
  const file = 'apps/main.ts'
  expect(selectTypeScriptProjects(files, file)).toEqual({
    defaultProject: null,
    candidates: [],
    basis: 'none',
  })
})

test('keeps a tracked build tooling config selectable alongside an application config', () => {
  const toolingConfig = 'build/tsconfig.tools.json'
  const toolingEntry = 'build/tools/bundle.ts'
  const appConfig = 'apps/web/tsconfig.json'
  const appEntry = 'apps/web/src/main.ts'
  const files = [
    appConfig,
    appEntry,
    toolingConfig,
    toolingEntry,
    'build/tsconfig.tools.tsbuildinfo',
    'build/tsconfig.tools.json.tsbuildinfo',
    'build/tools/bundle.js',
    'build/tools/bundle.js.map',
    'build/tools/bundle.d.ts',
  ]

  expect(selectTypeScriptProjects(files, toolingEntry)).toEqual({
    defaultProject: toolingConfig,
    candidates: [toolingConfig, appConfig],
    basis: 'single',
  })
  expect(selectTypeScriptProjects(files, appEntry)).toEqual({
    defaultProject: appConfig,
    candidates: [appConfig, toolingConfig],
    basis: 'ancestor',
  })
})

test.each(['dist/tsconfig.emit.json', 'out/tsconfig.json', 'coverage/jsconfig.report.json'])(
  'keeps the tracked config %s',
  (config) => {
    expect(selectTypeScriptProjects([config], 'src/main.ts')).toEqual({
      defaultProject: null,
      candidates: [config],
      basis: 'choice',
    })
  },
)

test('rejects unsafe query paths even when a root config is available', () => {
  const unsafe = [
    '',
    '../main.ts',
    'apps/../main.ts',
    'apps/.. /main.ts',
    './main.ts',
    '/main.ts',
    'C:main.ts',
    'C:/main.ts',
    '\\\\server\\share\\main.ts',
    'apps\\main.ts',
    'apps//main.ts',
    'apps/',
    'apps/.git/main.ts',
    'apps/node_modules/main.ts',
    'apps/main.ts\0',
    'apps/NUL.ts',
  ]
  for (const file of unsafe) {
    expect(selectTypeScriptProjects(['tsconfig.json'], file), JSON.stringify(file)).toEqual({
      defaultProject: null,
      candidates: [],
      basis: 'none',
    })
  }
})

test('returns every distinct candidate from a large snapshot', () => {
  const files = Array.from({ length: 1025 }, (_, index) => `apps/app-${index}/tsconfig.json`)
  expect(selectTypeScriptProjects(files, 'main.ts')).toEqual({
    defaultProject: null,
    candidates: files.toSorted(),
    basis: 'choice',
  })
})
