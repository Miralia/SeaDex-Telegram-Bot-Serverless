import test from 'node:test'
import assert from 'node:assert/strict'
import { runSyncTick, nextWatermark, updatedRecords } from '../src/sync.ts'
import { fixture } from './fixture.mjs'

test('idle tick probes both feeds without any writes', async t => {
  const { env, sql, requests, calls } = fixture(t)
  const changes = () => sql.prepare('SELECT total_changes() n').get().n
  const before = changes()
  await runSyncTick(env)
  assert.equal(changes(), before)
  assert.deepEqual(requests.map(url => url.searchParams.get('fields')), ['id,updated', 'id,updated'])
  assert.equal(calls.length, 1)
})

test('same timestamp across pages preserves all frontier IDs, including legacy timestamps', () => {
  const watermark = { updated: '2026-01-01T00:00:00Z', ids: ['prior'] }
  const records = Array.from({ length: 205 }, (_, i) => ({ id: String(i), updated: '2026-01-01 00:00:00.000Z' }))
  const next = nextWatermark(watermark, records)
  assert.equal(next.ids.length, 206)
  assert.deepEqual(updatedRecords(records, next, false), [])
})

test('rolled back write leaves watermark retryable and produces exactly one notification', async t => {
  const { env, sql, feeds, sent } = fixture(t)
  feeds.entries[0].notes = 'Note'
  feeds.entries[0].updated = '2026-01-02 00:00:00.000Z'
  sql.exec("CREATE TRIGGER fail BEFORE INSERT ON notification_outbox BEGIN SELECT RAISE(ABORT, 'offline'); END")
  await assert.rejects(runSyncTick(env), /offline/)
  assert.equal(sql.prepare('SELECT notes FROM entries').get().notes, null)
  sql.exec('DROP TRIGGER fail')
  await runSyncTick(env)
  await runSyncTick(env)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Note/)
  assert.ok(sql.prepare('SELECT sent_at FROM notification_outbox').get().sent_at)
})

test('simultaneous Telegram redelivery claims one update', async t => {
  const { webhook, sent } = fixture(t)
  await Promise.all([webhook('/show 1'), webhook('/show 1')])
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Bocchi/)
})

for (const [text, expected, budget] of [['/stats', /Entries/, 3], ['/random', /Bocchi/, 4], ['/show 1', /Bocchi/, 4], ['/search Bocchi', /Bocchi/, 5]]) {
  test(text + ' database budget and rendered reply', async t => {
    const { calls, sent, webhook } = fixture(t)
    assert.equal((await webhook(text)).status, 200)
    assert.match(sent[0].text, expected)
    assert.ok(calls.length <= budget)
    assert.doesNotMatch(calls.flat().join(" "), /files|DELETE FROM telegram/)
  })
}

test('unrelated messages are free and expired claims are reclaimable before cleanup', async t => {
  const { webhook, sql, calls, sent } = fixture(t)
  await webhook('hello')
  assert.equal(calls.length, 0)
  sql.exec("INSERT INTO telegram_update_dedupe VALUES (1, 'processing', '2000-01-01'), (2, 'done', '2000-01-01')")
  for (const id of [1, 2, 1, 2]) await webhook('/start', id)
  assert.equal(sent.length, 2)
})

test('skip aggregate scans for text edits, refresh when membership changes', async t => {
  const { env, calls, sql, feeds } = fixture(t)
  const entry = feeds.entries[0]
  entry.updated = '2026-01-02 00:00:00.000Z'
  entry.notes = 'text'
  await runSyncTick(env)
  assert.doesNotMatch(calls.flat().join(' '), /SUM[(]/)
  entry.updated = '2026-01-03 00:00:00.000Z'
  entry.incomplete = true
  await runSyncTick(env)
  assert.equal(sql.prepare('SELECT incomplete_count FROM stats').get().incomplete_count, 1)
})
