import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import { Miniflare } from 'miniflare'

test('workerd runs the hourly GitHub check and refuses redirects', { timeout: 20000 }, async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
  const app = { appId: '1', installationId: '2', repository: 'test/repo', privateKey: await exportPKCS8(privateKey) }
  const bundle = await build({
    bundle: true,
    write: false,
    format: 'esm',
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import worker from './src/worker.ts'
        export default {
          async fetch(request, env) {
            await env.DB.exec('CREATE TABLE IF NOT EXISTS sync_state(name TEXT PRIMARY KEY, value TEXT, updated_at TEXT)')
            await env.DB.exec('CREATE TABLE IF NOT EXISTS telegram_update_dedupe(update_id INTEGER PRIMARY KEY, updated_at TEXT)')
            try {
              await worker.scheduled({ cron: '17 * * * *' }, env)
              const rows = await env.DB.prepare('SELECT name, value FROM sync_state ORDER BY name').raw()
              return Response.json(rows)
            } catch (error) {
              return Response.json(error.message, { status: 500 })
            }
          }
        }
      `
    }
  })
  const calls = []
  let redirect = false
  const updated = new Date().toISOString()
  async function github(request) {
    const url = new URL(request.url)
    calls.push(url.pathname)
    assert.equal(url.origin, 'https://api.github.com')
    const auth = request.headers.get('authorization')
    if (url.pathname === '/app/installations/2/access_tokens') {
      assert.equal(request.method, 'POST')
      await jwtVerify(auth.slice(7), publicKey, { issuer: '1', algorithms: ['RS256'] })
      assert.deepEqual(await request.json(), { repositories: ['repo'], permissions: { actions: 'write' } })
      if (redirect) return Response.redirect('https://other.invalid/', 302)
      return Response.json({ token: 'mock' })
    }
    assert.equal(auth, 'Bearer mock')
    if (url.pathname.endsWith('/runs')) {
      return Response.json({ workflow_runs: [{ status: 'completed', conclusion: 'success', updated_at: updated }] })
    }
    return Response.json({ state: 'active' })
  }
  const mf = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: 'maintenance-test',
        compatibilityDate: '2026-08-06',
        manifest: {
          mainModule: 'worker.mjs',
          modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } }
        },
        env: {
          MAINTENANCE_APP: { type: 'text', value: JSON.stringify(app) },
          DB: { type: 'd1', id: 'DB' }
        }
      },
      dev: { outboundService: { type: 'fetcher', handler: github } }
    }]
  })
  t.after(() => mf.dispose())
  const run = async () => (await mf.dispatchFetch('https://local.invalid/')).json()
  assert.deepEqual(await run(), ['backup.yml', 'metadata.yml'].map(name => [name, String(Date.parse(updated))]))
  assert.equal(calls.length, 5)

  redirect = true
  calls.length = 0
  assert.match(await run(), /access_tokens returned 302/)
  assert.deepEqual(calls, ['/app/installations/2/access_tokens'])
})
