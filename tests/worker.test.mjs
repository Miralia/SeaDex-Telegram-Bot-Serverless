import test from 'node:test'
import worker from '../src/worker.ts'
import assert from 'node:assert/strict'
import { runSyncTick, nextWatermark, updatedRecords } from '../src/sync.ts'
import { fixture } from './fixture.mjs'
import { getRandomAnime } from '../src/repository.ts'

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
  assert.equal(sent.length, 0)
  sql.exec("UPDATE sync_state SET value=json_set(value, '$.retryAt', 0) WHERE name='sync_failure'")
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

test('random lookup skips gaps, incomplete entries and missing IDs in one query', async t => {
  const { sql, env, calls } = fixture(t)
  sql.exec(`INSERT INTO entries(rowid, id, alid, incomplete, updated) VALUES
    (3, 'incomplete', 3, 1, 'now'), (4, 'missing', NULL, 0, 'now'), (10000, 'other', 5, 0, 'now')`)
  const draws = [1, 2, 3, 9999, 0, 0]
  let attempts = 0
  sql.function('random', () => BigInt(draws[attempts++] ?? 1))
  const picked = await getRandomAnime(env.DB)
  assert.equal(picked.entry.id, 'other')
  assert.equal(picked.metadata, null)
  assert.equal(attempts, 6)
  assert.equal(calls.length, 1)

  // All later draws land in a gap, forcing the fallback.
  sql.exec("DELETE FROM entries WHERE id='other'")
  assert.equal((await getRandomAnime(env.DB)).metadata.title, 'Bocchi')
  sql.exec("DELETE FROM entries WHERE id='e'")
  assert.deepEqual(await getRandomAnime(env.DB), { entry: null, metadata: null })
  sql.exec('DELETE FROM entries')
  assert.deepEqual(await getRandomAnime(env.DB), { entry: null, metadata: null })
})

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

function pendingPush(sql, replyMarkup) {
  const data = JSON.stringify({ chatId: '123', metadata: { title: 'Bocchi' }, caption: 'news', replyMarkup })
  sql.prepare("INSERT INTO notification_outbox(chat_id, payload, available_at, created_at) VALUES ('123', ?, '2000', '2000')").run(data)
}

test('relative and malformed button URLs in a queued push do not block valid links', async t => {
  const { env, sql, sent } = fixture(t)
  const valid = { text: 'Alt', url: 'https://example.org/view/12' }
  pendingPush(sql, { inline_keyboard: [
    [{ text: 'Best', url: '/torrent/12345' }, valid],
    [{ text: 'Alt', url: 'https://bad host' }]
  ] })
  await runSyncTick(env)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].reply_markup.inline_keyboard, [[valid]])
  assert.ok(sql.prepare('SELECT sent_at FROM notification_outbox').get().sent_at)
})

test('an explicit Telegram button rejection permits one retry without the keyboard', async t => {
  const { env, sql, fetch, sent } = fixture(t)
  pendingPush(sql, { inline_keyboard: [[{ text: 'Best', url: 'https://example.org/view/42' }]] })
  fetch.mock.mockImplementationOnce(() => Response.json({
    ok: false, description: 'Bad Request: BUTTON_URL_INVALID'
  }, { status: 400 }))
  await runSyncTick(env)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].reply_markup, undefined)
  assert.equal(sent[0].text, 'news')
  assert.ok(sql.prepare('SELECT sent_at FROM notification_outbox').get().sent_at)
})

test('a crash after publishing cannot cause a second send', async t => {
  const { env, sql, sent } = fixture(t)
  pendingPush(sql)
  sql.exec("CREATE TRIGGER fail BEFORE UPDATE OF sent_at ON notification_outbox BEGIN SELECT RAISE(ABORT, 'offline'); END")
  await assert.rejects(runSyncTick(env), /offline/)
  sql.exec('DROP TRIGGER fail')
  await runSyncTick(env)
  assert.equal(sent.length, 1)
  assert.match(sql.prepare('SELECT last_error FROM notification_outbox').get().last_error, /^unconfirmed/)
})

test('concurrent consumers cannot claim the same outbox row', async t => {
  const { env, sql, sent } = fixture(t)
  pendingPush(sql)
  await Promise.all([runSyncTick(env), runSyncTick(env)])
  assert.equal(sent.length, 1)
})

for (const [name, failure] of [
  ['lost connection', () => { throw new TypeError('connection reset') }],
  ['unreadable reply', () => new Response('<html>', { status: 400 })],
  ['upstream timeout', () => Response.json({ ok: false }, { status: 504 })]
]) {
  test(name + ' closes an uncertain delivery until manual replay', async t => {
    const { env, sql, sent, fetch } = fixture(t)
    pendingPush(sql)
    fetch.mock.mockImplementationOnce(failure)
    await runSyncTick(env)
    assert.match(sql.prepare('SELECT last_error FROM notification_outbox').get().last_error, /^unconfirmed/)
    await runSyncTick(env)
    assert.equal(sent.length, 0)
  })
}

test('legacy dedupe keys are honored on a replayed source change', async t => {
  const { env, sql, feeds, sent } = fixture(t)
  const before = sql.prepare('SELECT * FROM sync_state').all()
  feeds.entries[0].notes = 'Note'
  feeds.entries[0].updated = '2026-01-02 00:00:00.000Z'
  await runSyncTick(env)
  assert.equal(sql.prepare('SELECT length(dedupe_key) n FROM notification_outbox').get().n, 64)
  sql.exec('UPDATE notification_outbox SET dedupe_key=payload; UPDATE entries SET notes=NULL')
  for (const row of before) sql.prepare('INSERT OR REPLACE INTO sync_state VALUES (?,?,?)').run(row.name, row.value, row.updated_at)
  await runSyncTick(env)
  assert.equal(sent.length, 1)
})

test('a malformed page preserves the watermark and backs off while outbox stays live', async t => {
  const { env, sql, feeds, sent } = fixture(t)
  const before = sql.prepare("SELECT value FROM sync_state WHERE name='entries_watermark'").get().value
  feeds.entries = []
  await assert.rejects(runSyncTick(env), /Invalid SeaDex/)
  pendingPush(sql)
  await runSyncTick(env)
  assert.equal(sent.length, 1)
  assert.equal(sql.prepare("SELECT value FROM sync_state WHERE name='entries_watermark'").get().value, before)
})

test('historical repairs are silent, ignore the current frontier and never delete', async t => {
  const { env, sql, state, fetch, sent } = fixture(t)
  state('reconcile', { collection: 'entries', page: 1, next: 0 })
  fetch.mock.mockImplementationOnce(() => Response.json({ totalPages: 1, items: [
    { id: 'old', updated: '2020-01-01 00:00:00.000Z', trs: [] },
    { id: 'e', updated: '2026-02-01 00:00:00.000Z', trs: [], notes: 'future' }
  ] }), 2)
  await runSyncTick(env)
  assert.equal(sql.prepare('SELECT count(*) n FROM entries').get().n, 2)
  assert.equal(sql.prepare("SELECT notes FROM entries WHERE id='e'").get().notes, null)
  assert.equal(sent.length, 0)
})

test('a missing parent uses one filtered query instead of walking all pages', async t => {
  const { env, feeds, requests, sql } = fixture(t)
  feeds.torrents.unshift({ id: 't2', isBest: false, tags: [], files: [], updated: '2026-01-02 00:00:00.000Z' })
  await runSyncTick(env)
  const queries = requests.filter(url => url.pathname.includes('/entries/'))
  assert.equal(queries.length, 2)
  assert.equal(queries[1].searchParams.get('filter'), 'trs ~ "t2"')
  assert.equal(sql.prepare('SELECT torrent_count FROM stats').get().torrent_count, 2)
})

test('queue drops stale periodic work while retaining recovery ticks and legacy messages', async t => {
  const { env, calls } = fixture(t)
  let acks = 0
  const messages = [Date.UTC(2020, 1, 1, 2, 1), Date.UTC(2020, 1, 1, 2, 15), undefined].map(scheduledAt => ({
    body: { kind: 'sync_tick', scheduledAt }, ack() { acks++ }, retry: assert.fail
  }))
  await worker.queue({ messages }, env)
  assert.equal(acks, 3)
  assert.equal(calls.length, 2)
})

test('a 429 schedules a durable retry without blocking the queue or sending early', async t => {
  const { env, sql, sent, fetch } = fixture(t)
  pendingPush(sql)
  const before = Date.now()
  fetch.mock.mockImplementationOnce(() => Response.json({ ok: false, parameters: { retry_after: 3600 } }, { status: 429 }))
  await runSyncTick(env)
  const row = sql.prepare('SELECT * FROM notification_outbox').get()
  assert.equal(row.failed_at, null)
  assert.equal(row.attempts, 1)
  assert.ok(Date.parse(row.available_at) >= before + 3600000)
  await runSyncTick(env)
  assert.equal(sent.length, 0)
  sql.exec("UPDATE notification_outbox SET available_at='2000'")
  await runSyncTick(env)
  assert.equal(sent.length, 1)
})

test('a lost reply to a user command cannot create a second error message', async t => {
  const { webhook, sent, fetch } = fixture(t)
  fetch.mock.mockImplementationOnce(() => { throw new TypeError('connection reset') })
  await webhook('/start')
  await webhook('/start')
  assert.equal(sent.length, 0)
  assert.equal(fetch.mock.callCount(), 1)
})

test('a burst across pages batches metadata and drains the outbox in order', async t => {
  const { env, sql, feeds, calls, sent } = fixture(t)
  const added = Array.from({ length: 105 }, (_, i) => ({
    id: 'n' + String(i).padStart(3, '0'), alID: i + 2, updated: '2026-02-01 00:00:00.000Z', trs: []
  }))
  feeds.entries.unshift(...added)
  await runSyncTick(env)
  assert.equal(calls.flat().filter(query => query.includes('FROM anime_metadata\n')).length, 2)
  assert.equal(sent.length, 10)
  assert.equal(sql.prepare('SELECT count(*) n FROM notification_outbox').get().n, 105)
  assert.equal(sql.prepare('SELECT entry_count FROM stats').get().entry_count, 106)
  for (let i = 0; i < 11; i++) await runSyncTick(env)
  assert.equal(sent.length, 105)
  assert.equal(new Set(sent.map(message => message.text)).size, 105)
  assert.match(sent[0].text, /Anime.*2/)
  assert.match(sent.at(-1).text, /Anime.*106/)
})
