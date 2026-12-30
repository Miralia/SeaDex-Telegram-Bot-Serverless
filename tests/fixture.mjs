import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import worker from '../src/worker.ts'
import { probeHash } from '../src/sync.ts'

// Exercise the actual SQLite statements, FTS and triggers. Count D1 round trips
// separately from statements, including atomic rollback on a failed batch.
export function fixture(t) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  for (const file of readdirSync('schema').sort()) {
    if (!file.endsWith('.sql')) continue
    sql.exec(readFileSync('schema/' + file, 'utf8'))
  }
  const calls = []
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query)
      let args = []
      return {
        query,
        bind(...values) { args = values; return this },
        execute() {
          const start = sql.prepare('SELECT total_changes() AS n').get().n
          const results = statement.all(...args)
          const changes = sql.prepare('SELECT total_changes() AS n').get().n - start
          return { results, success: true, meta: { changes } }
        },
        async all() { calls.push([query]); return this.execute() },
        async first() { return (await this.all()).results[0] ?? null },
        async run() { return this.all() }
      }
    },
    async batch(statements) {
      calls.push(statements.map(s => s.query))
      sql.exec('BEGIN')
      try {
        const result = statements.map(s => s.execute())
        sql.exec('COMMIT')
        return result
      } catch (error) {
        sql.exec('ROLLBACK')
        throw error
      }
    }
  }
  const env = { DB, SEADEX_API_URL: 'https://seadex.invalid/api', TELEGRAM_WEBHOOK_SECRET: 'local', TELEGRAM_BOT_TOKEN: 'local', TELEGRAM_PUSH_IDS: '123' }
  const sent = []
  const requests = []
  const updated = '2026-01-01 00:00:00.000Z'
  const feeds = { entries: [{ id: 'e', alID: 1, updated, trs: ['t'] }], torrents: [{ id: 't', updated, tracker: 'Nyaa', isBest: true, files: [], tags: [] }] }
  const state = (key, value) => sql.prepare('INSERT OR REPLACE INTO sync_state VALUES (?, ?, ?)').run(key, JSON.stringify(value), updated)
  state('sync_initialized', {})
  state('sync_heartbeat', Date.now())
  state('reconcile', { collection: 'entries', page: 1, next: Date.now() + 3600000 })
  for (const [collection, items] of Object.entries(feeds)) {
    state(collection + '_watermark', { updated, ids: [items[0].id] })
    state(collection + '_probe', probeHash([{ id: items[0].id, updated }]))
  }
  sql.exec(`INSERT INTO entries(id, alid, trs, updated) VALUES ('e', 1, '["t"]', '${updated}');
    INSERT INTO torrents(id, tracker, is_best, updated) VALUES ('t', 'Nyaa', 1, '${updated}');
    INSERT INTO anime_metadata(anilist_id,title,search_text,source_fingerprint,updated_at) VALUES (1,'Bocchi','bocchi','x','x');
    INSERT INTO anime_metadata_fts(rowid,anilist_id,title,search_text) VALUES (1,1,'Bocchi','bocchi');
    INSERT INTO stats(id,entry_count,torrent_count) VALUES (1,1,1);`)
  const fetch = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    if (url.host === 'api.telegram.org') {
      sent.push({ method: url.pathname.split('/').at(-1), ...JSON.parse(init.body) })
      return Response.json({ ok: true, result: {} })
    }
    requests.push(url)
    const collection = url.pathname.split('/').at(-2)
    const all = feeds[collection]
    const size = Number(url.searchParams.get('perPage'))
    const start = (Number(url.searchParams.get('page')) - 1) * size
    const fields = url.searchParams.get('fields')?.split(',')
    const items = all.slice(start, start + size).map(row => fields ? Object.fromEntries(fields.map(k => [k, row[k]])) : row)
    return Response.json({ items, totalPages: Math.ceil(all.length / size) })
  })
  const webhook = (text, id = 1) => worker.fetch(new Request('https://local.invalid/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'local' },
    body: JSON.stringify({ update_id: id, message: { message_id: id, chat: { id: 1 }, text } })
  }), env)
  return { env, calls, sql, feeds, sent, requests, fetch, webhook, state }
}
