import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { it } from 'vitest'

it('keeps optional clients and parsers cold until their feature is used', () => {
  execFileSync(process.execPath, ['--input-type=module', '-'], {
    cwd: new URL('../', import.meta.url),
    env: { TEMP: tmpdir() },
    input: `
      import assert from 'node:assert/strict'
      import { mkdtempDisposableSync } from 'node:fs'
      import { registerHooks } from 'node:module'
      import { join } from 'node:path'

      const watched = ['yaml', 'parse5', 'vscode-languageserver-protocol', '@ih-neo/mcp-client', '@ih-neo/web-search']
      const resolved = new Map()
      const loaded = new Set()
      registerHooks({
        resolve(id, context, next) {
          const result = next(id, context)
          const name = watched.find(pkg => id === pkg || id.startsWith(pkg + '/'))
          if (name) resolved.set(result.url, name)
          return result
        },
        load(url, context, next) {
          const result = next(url, context)
          if (resolved.has(url)) loaded.add(resolved.get(url))
          return result
        },
      })
      globalThis.fetch = () => assert.fail('Unexpected network request')
      const { localWorkspace, withResource } = await import('@ih-neo/local-session')
      assert.deepEqual([...loaded], [], 'package import')

      using project = mkdtempDisposableSync(join(process.env.TEMP, 'neo-optional-'))
      class CommitLogNotFoundError extends Error {}
      const storage = {
        COMMIT_LOG_GENERATION: 1,
        CommitLogNotFoundError,
        async openCommitLog(_, mode) {
          assert.equal(mode, 'read')
          throw new CommitLogNotFoundError()
        },
      }
      const runtime = { load: id => id === 'session-commit-log' ? storage : undefined }
      const home = join(project.path, 'state')
      await withResource(await localWorkspace(project.path, { home, runtime }), async ws => {
        assert.deepEqual(await ws.list(), [])
        assert.deepEqual((await ws.services.status('demo')).instances, [])
        const skills = await ws.skills('demo')
        assert.deepEqual([...loaded], [], 'offline queries')

        const { searchProvider, fetchProvider } = await import('./src/search-provider.mjs')
        assert.equal(searchProvider({ searchProvider: 'auto' }).tool.definition.name, 'web_search')
        assert.equal(fetchProvider({ fetchProvider: 'http' }).tool.definition.name, 'web_fetch')
        assert.deepEqual([...loaded], [], 'web tool discovery')

        const { officialDocsTool } = await import('./src/official-docs.mjs')
        const ctx = { signal: new AbortController().signal }
        const args = { url: 'https://nodejs.org/api/buffer.html' }
        const unavailable = officialDocsTool(async () => new Response(null, { status: 503 }))
        assert.equal((await unavailable.execute(args, ctx)).errorCode, 'DOCS_HTTP_UNAVAILABLE')
        assert.deepEqual([...loaded], [], 'unavailable document')

        const docs = officialDocsTool(async () =>
          new Response('<main><p>Buffer</p></main>', { headers: { 'content-type': 'text/html' } })
        )
        assert.equal(JSON.parse((await docs.execute(args, ctx)).content).text, 'Buffer')
        assert.deepEqual([...loaded], ['parse5'])

        assert.deepEqual((await skills.list('.', ctx.signal)).skills, [])
        assert.deepEqual([...loaded], ['parse5', 'yaml'])
      })
    `,
  })
})
