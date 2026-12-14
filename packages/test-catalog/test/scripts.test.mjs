import { expect, test } from 'vitest'
import { inspectTestScripts } from '@ih-neo/test-catalog'

function inspect(scripts, packageDir) {
  return inspectTestScripts(JSON.stringify({ name: 'fixture', scripts }), packageDir)
}

test('catalogs the direct test form declared by Neo packages', () => {
  expect(
    inspect({ test: 'vitest run test', build: 'tsc -p tsconfig.build.json' }, './packages/example'),
  ).toEqual({
    packageDir: 'packages/example',
    name: 'fixture',
    scripts: [{ name: 'test', command: 'vitest run test', supported: true, projects: [], filters: ['test'] }],
  })
  expect(inspect({ test: 'vitest' }).scripts[0]).toMatchObject({ supported: true, filters: [] })
})

test('preserves the DSH root build step in the original unsupported command', () => {
  const testCommand = 'pnpm run build:native-system && vitest run'
  const scripts = {
    test: testCommand,
    'test:coverage': testCommand + ' --coverage',
    'test:e2e': 'vitest run --config vitest.e2e.config.ts',
    'build:native-system': 'tsx native/system/scripts/build.ts --host-addon-only',
  }
  expect(inspect(scripts, './').scripts).toEqual([
    {
      name: 'test',
      command: testCommand,
      supported: false,
      reason: expect.stringMatching(/shell chaining/i),
      projects: [],
      filters: [],
    },
    {
      name: 'test:coverage',
      command: scripts['test:coverage'],
      supported: false,
      reason: expect.any(String),
      projects: [],
      filters: [],
    },
    {
      name: 'test:e2e',
      command: scripts['test:e2e'],
      supported: true,
      config: 'vitest.e2e.config.ts',
      projects: [],
      filters: [],
    },
  ])
})

test('preserves quoted spaces, repeated projects, and relative filter order', () => {
  const command =
    '  "vitest"\trun --config="./test configs/vitest.config.ts" "./specs/A & B/" --project "Web UI" --project=api \'./specs/unit tests\'  '
  expect(inspect({ 'vitest:smoke': command }).scripts).toEqual([
    {
      name: 'vitest:smoke',
      command,
      supported: true,
      config: 'test configs/vitest.config.ts',
      projects: ['Web UI', 'api'],
      filters: ['specs/A & B/', 'specs/unit tests'],
    },
  ])
  expect(
    inspect({ smoke: "vitest --project='Web UI' --config ./vitest.config.ts ./test" }).scripts[0],
  ).toMatchObject({
    name: 'smoke',
    supported: true,
    projects: ['Web UI'],
    config: 'vitest.config.ts',
    filters: ['test'],
  })
})

test.each([
  ['--config ../../vitest.config.ts', '../../vitest.config.ts'],
  ['--config="./../shared configs/vitest.config.ts"', '../shared configs/vitest.config.ts'],
  ["--config 'config/.././book.config.ts'", 'config/.././book.config.ts'],
])('allows %s when it resolves within the repo and preserves the relative spelling', (option, config) => {
  const command = 'vitest run ' + option + ' test'
  expect(inspect({ test: command }, './packages/book')).toEqual({
    packageDir: 'packages/book',
    name: 'fixture',
    scripts: [{ name: 'test', command, supported: true, config, projects: [], filters: ['test'] }],
  })
})

test.each([
  ['../../../outside/config.ts', /within the repository/],
  ['../../config/../../packages/book/config.ts', /within the repository/],
  ['../../.GiT/config', /within the repository/],
  ['../../.git/../vitest.config.ts', /within the repository/],
  ['"../../git~1/config"', /within the repository/],
  ['../../NODE_MODULES/pkg/config.ts', /within the repository/],
  ['../../.pnpm-store/dep/config.ts', /within the repository/],
  ['../../NUL.ts', /within the repository/],
  ['../../vitest.config.ts:stream', /within the repository/],
  ['../../--watch', /within the repository/],
  ['../../config/.', /within the repository/],
  ['../config/..', /within the repository/],
  ['"../../$CONFIG"', /substitutions/],
])('rejects unsafe config %s from a nested package', (option, reason) => {
  const command = 'vitest run --config ' + option + ' test'
  expect(inspect({ test: command }, 'packages/book').scripts).toEqual([
    {
      name: 'test',
      command,
      supported: false,
      reason: expect.stringMatching(reason),
      projects: [],
      filters: [],
    },
  ])
})

test('keeps parent traversal unsupported for filters in nested packages', () => {
  const command = 'vitest run --config ../../vitest.config.ts ../sibling/test'
  expect(inspect({ test: command }, 'packages/book').scripts).toEqual([
    {
      name: 'test',
      command,
      supported: false,
      reason: expect.stringMatching(/filters/),
      projects: [],
      filters: [],
    },
  ])
})

test('lists test-related names and direct Vitest aliases in deterministic order', () => {
  expect(
    inspect({
      z: 'vitest run',
      e2e: 'pnpm exec vitest run --config vitest.e2e.config.ts',
      deps: 'npm add vitest',
      testing: 'echo no',
      'contest:unit': 'echo no',
      'test-unit': 'node --test',
      'unit:test': 'pnpm test',
      vitest: 'npx vitest',
      'dev:tools': 'echo vitest',
      __proto__: null,
    }).scripts.map(({ name, supported }) => [name, supported]),
  ).toEqual([
    ['e2e', false],
    ['test-unit', false],
    ['unit:test', false],
    ['vitest', false],
    ['z', true],
  ])
})

test('reports lifecycle companions and blocks their paired script even for malformed hooks', () => {
  const scripts = inspect({
    pretest: 'node setup.mjs',
    test: 'vitest run',
    posttest: 'vitest run post',
    'test:unit': 'vitest run unit',
    'posttest:unit': null,
    verify: 'vitest run smoke',
    preverify: 'node setup.mjs',
    prepare: 'node unrelated.mjs',
    'pretest:orphan': 'vitest run',
  }).scripts
  expect(scripts.map(({ name, supported }) => [name, supported])).toEqual([
    ['posttest', false],
    ['posttest:unit', false],
    ['pretest', false],
    ['pretest:orphan', false],
    ['preverify', false],
    ['test', false],
    ['test:unit', false],
    ['verify', false],
  ])
  expect(scripts.find(({ name }) => name === 'test')?.reason).toContain('"pretest"')
  expect(scripts.find(({ name }) => name === 'test:unit')?.reason).toContain('"posttest:unit"')
  expect(scripts.find(({ name }) => name === 'verify')?.reason).toContain('"preverify"')
})

test.each([
  ['pnpm exec vitest run', /direct Vitest/],
  ['npm run test:unit', /direct Vitest/],
  ['npx vitest run', /direct Vitest/],
  ['./node_modules/.bin/vitest run', /direct Vitest/],
  ['CI=1 vitest run', /direct Vitest/],
  ['vitest run && node cleanup.mjs', /shell chaining/i],
  ['vitest run > results', /redirection/],
  ['vitest run\nnode setup.mjs', /Multiline/],
  ['vitest run test;echo end', /shell chaining/i],
  ['vitest run # comment', /comments/],
  ['vitest run ./te^st', /escapes/],
  ['vitest run %TEST_DIR%', /substitutions/],
  ['vitest run "$TEST_DIR"', /substitutions/],
  ['vitest run $(pwd)', /substitutions/],
  ['vitest run "suite', /unterminated quote/],
  ['vitest run "suite"file', /closing quote/],
  ['vitest run suit"e"', /whole argument/],
  ['vitest watch', /watch/i],
  ['vitest --config vitest.config.ts list', /Other Vitest commands/],
  ['vitest --config vitest.config.ts run', /directly after vitest/],
  ['vitest run --watch=false', /watch/],
  ['vitest run --ui', /UI/],
  ['vitest run --coverage.enabled', /coverage/],
  ['vitest run --reporter=json', /Unsupported Vitest option/],
  ['vitest run -c vitest.config.ts', /Unsupported Vitest option/],
  ['vitest run -- test', /Unsupported Vitest option/],
  ['vitest run --config', /requires a value/],
  ['vitest run --config="" test', /requires a value/],
  ['vitest run --config --project ui', /requires a value/],
  ['vitest run --config a --config=b', /only once/],
  ['vitest run --project --watch', /requires a value/],
  ['vitest run --project "*ui"', /literal project name/],
  ['vitest run --config ../vitest.config.ts', /package-relative file/],
  ['vitest run --config=config/', /package-relative file/],
  ['vitest run --config C:/vitest.config.ts', /package-relative file/],
  ['vitest run ../test', /package-relative paths/],
  ['vitest run //machine/share/test', /package-relative paths/],
  ['vitest run ./--watch', /package-relative paths/],
  ['vitest run test/../src', /package-relative paths/],
  ['vitest run ./', /package-relative paths/],
  ['vitest run .Git/test', /package-relative paths/],
  ['vitest run ./tests//unit', /package-relative paths/],
  ['vitest run ./tests/*', /unquoted patterns/],
  ['vitest run ""', /package-relative paths/],
])('rejects %s without returning a partially parsed command', (command, reason) => {
  expect(inspect({ test: command }).scripts).toEqual([
    {
      name: 'test',
      command,
      supported: false,
      reason: expect.stringMatching(reason),
      projects: [],
      filters: [],
    },
  ])
})

test('handles missing, malformed and ambiguous manifest data', () => {
  for (const text of [
    '{',
    'null',
    '[]',
    '{"scripts":{"test":"vitest run"},"scripts":{"test":"vitest run"}}',
    '{"scripts":{"test":"vitest run","t\\u0065st":"vitest run"}}',
  ]) {
    expect(inspectTestScripts(text)).toEqual({ packageDir: '.', name: null, scripts: [] })
  }
  expect(inspectTestScripts('{"name":"pkg","scripts":[]}')).toEqual({
    packageDir: '.',
    name: 'pkg',
    scripts: [],
  })
  expect(inspectTestScripts('{"name":1,"scripts":{"test":42}}')).toEqual({
    packageDir: '.',
    name: null,
    scripts: [
      {
        name: 'test',
        command: '',
        supported: false,
        reason: expect.stringMatching(/command string/),
        projects: [],
        filters: [],
      },
    ],
  })
  expect(inspect({ test: '  ' }).scripts[0]).toMatchObject({ supported: false })
})

test.each(['', '/outside', '../outside', 'C:/outside', 'pkg\\sub', 'pkg/../sibling'])(
  'rejects an unsafe package directory %j',
  (packageDir) => expect(() => inspect({}, packageDir)).toThrow(/packageDir/),
)
