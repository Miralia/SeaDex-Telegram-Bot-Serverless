import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

test('restore checks all source counts, foreign keys, checksum and derived tables', t => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const archive = join(dir, 'backup.sql.gz')
  const tables = ['anime_metadata','entries','torrents','metadata_builds','metadata_stats','notification_outbox',
    'stats','sync_diffs','sync_runs','sync_state','telegram_update_dedupe']
  const counts = Object.fromEntries(tables.map(name => [name, 0]))
  counts.entries = 1
  counts.anime_metadata = 1
  const verify = () => execFileSync('./scripts/restore-d1.sh', ['--verify', archive], { stdio: 'pipe' })
  const write = (extra = '') => {
    const data = gzipSync(`INSERT INTO entries (id,trs,updated) VALUES ('e','["t","t"]','now');
      INSERT INTO anime_metadata (anilist_id,title,search_text,source_fingerprint,updated_at) VALUES (1,'Bocchi','bocchi','x','now');
      ${extra}`)
    writeFileSync(archive, data)
    writeFileSync(archive + '.manifest.json', JSON.stringify({ source_tables: tables, row_counts: counts,
      sha256: createHash('sha256').update(data).digest('hex') }))
  }
  write()
  assert.match(String(verify()), /Verified all/)
  writeFileSync(archive, 'corrupt')
  assert.throws(verify, /SHA-256 mismatch/)
  counts.telegram_update_dedupe = 1
  write()
  assert.throws(verify, /Row count mismatch for telegram_update_dedupe/)
  counts.telegram_update_dedupe = 0
  counts.sync_diffs = 1
  write("PRAGMA foreign_keys=OFF; INSERT INTO sync_diffs VALUES (1,'missing','added','entry','e','{}','now');")
  assert.throws(verify, /Orphaned foreign key/)
})
