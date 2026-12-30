import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'

const [, , database, manifest] = process.argv
const db = new DatabaseSync(database, { readOnly: true })
const { row_counts: counts, source_tables: tables } = JSON.parse(readFileSync(manifest, 'utf8'))
const sources = ['anime_metadata', 'entries', 'torrents', 'metadata_builds', 'metadata_stats',
  'notification_outbox', 'stats', 'sync_diffs', 'sync_runs', 'sync_state', 'telegram_update_dedupe']
assert.deepEqual(tables.toSorted(), sources.toSorted(), 'Unexpected source table list')
for (const table of sources) {
  const actual = db.prepare('SELECT count(*) n FROM ' + table).get().n
  assert.equal(actual, counts[table], 'Row count mismatch for ' + table)
}
assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined, 'Orphaned foreign key')
assert.equal(db.prepare('SELECT count(*) n FROM anime_metadata_fts').get().n, counts.anime_metadata)
assert.equal(db.prepare(`SELECT 1 FROM anime_metadata m LEFT JOIN anime_metadata_fts f ON f.rowid = m.anilist_id
  WHERE f.rowid IS NULL OR f.title IS NOT m.title OR f.search_text IS NOT m.search_text LIMIT 1`).get(), undefined, 'Incorrect FTS content')
const relations = `SELECT DISTINCT e.id, j.value FROM entries e, json_each(e.trs) j WHERE j.type='text'`
const materialized = 'SELECT entry_id, torrent_id FROM entry_torrents'
for (const [left, right] of [[relations, materialized], [materialized, relations]]) {
  assert.equal(db.prepare(left + ' EXCEPT ' + right + ' LIMIT 1').get(), undefined, 'Incorrect entry_torrents')
}
db.close()
console.log('Verified all source tables, integrity, foreign keys, FTS and entry_torrents')
