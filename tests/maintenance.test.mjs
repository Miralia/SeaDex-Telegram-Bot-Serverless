import test from 'node:test'
import assert from 'node:assert/strict'
import { exportPKCS8, generateKeyPair } from 'jose'
import worker from '../src/worker.ts'
import { checkWorkflow } from '../src/maintenance.ts'
import { fixture } from './fixture.mjs'

const hour = 3600000
function completed(age, conclusion = 'success') {
  return { status: 'completed', updated_at: new Date(Date.now() - age * hour).toISOString(), conclusion }
}

for (const [name, runs, expected] of [
  ['recent success', [completed(20)], 0],
  ['stale success', [completed(31)], 1],
  ['queued', [{ status: 'queued' }, completed(50)], 0],
  ['failure cooldown', [completed(0.5, 'failure')], 0],
  ['persistent failure', Array(4).fill(completed(5, 'failure')), 0],
  ['retry after outage', [completed(2, 'failure'), completed(29)], 1],
  ['empty history', [], 1]
]) {
  test('maintenance concurrent ticks: ' + name, async t => {
    const { env, fetch } = fixture(t)
    let dispatched = 0
    fetch.mock.mockImplementation(async (url, init) => {
      if (url.endsWith('/dispatches')) {
        assert.deepEqual(JSON.parse(init.body), { ref: 'main' })
        dispatched++
        return new Response(null, { status: 204 })
      }
      return Response.json(url.includes('/runs?') ? { workflow_runs: runs } : { state: 'active' })
    })
    const run = () => checkWorkflow(env.DB, '/workflow', 'mock')
    await Promise.all([run(), run()])
    assert.equal(dispatched, expected)
  })
}

test('HEAD monitors get the same health status without a body or an extra D1 read', async t => {
  const { env, state, calls } = fixture(t)
  async function check(path, expected, reads) {
    const before = calls.length
    const response = await worker.fetch(new Request('https://local.invalid' + path, { method: 'HEAD' }), env)
    assert.equal(response.status, expected)
    assert.equal(response.body, null)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(calls.length - before, reads)
  }
  await check('/health/ready', 200, 1)
  state('sync_heartbeat', Date.now() - hour)
  await check('/health/ready', 503, 1)
  await check('/health', 200, 0)
  env.PUBLIC_API_RATE_LIMITER = { limit: async () => ({ success: false }) }
  await check('/health/ready', 429, 0)
})

test('hourly cron authenticates, restores inactive workflow, respects manual pause and reports stale jobs', async t => {
  const { env, fetch, state, sql } = fixture(t)
  const { privateKey } = await generateKeyPair('RS256', { extractable: true })
  env.MAINTENANCE_APP = JSON.stringify({ repository: 'test/repo', privateKey: await exportPKCS8(privateKey), appId: '1', installationId: '2' })
  sql.exec("INSERT INTO telegram_update_dedupe VALUES (1,'done','1999')")
  const calls = []
  fetch.mock.mockImplementation(async (url, init) => {
    calls.push([new URL(url).pathname, init.method])
    if (url.includes('/access_tokens')) return Response.json({ token: 'mock' })
    if (url.endsWith('/enable')) return new Response(null, { status: 204 })
    if (url.includes('/runs?')) return Response.json({ workflow_runs: [completed(12)] })
    return Response.json({ state: url.endsWith('backup.yml') ? 'disabled_inactivity' : 'disabled_manually' })
  })
  await assert.rejects(worker.scheduled({ cron: '17 * * * *' }, env), /Workflow checks failed/)
  assert.equal(sql.prepare('SELECT count(*) n FROM telegram_update_dedupe').get().n, 0)
  assert.deepEqual(calls.filter(([, method]) => method === 'PUT'), [['/repos/test/repo/actions/workflows/backup.yml/enable', 'PUT']])
  const ready = () => worker.fetch(new Request('https://local.invalid/health/ready'), env)
  assert.equal((await ready()).status, 503)
  state('metadata.yml', Date.now())
  assert.equal((await ready()).status, 200)
  state('sync_heartbeat', Date.now() - hour)
  assert.equal((await ready()).status, 503)
})
