import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixture } from './fixture.mjs'

test('metadata import handles cache loss, rollback, missing rows, no-op and incomplete sources', t => {
  const { sql } = fixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'seadex-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = name => join(dir, name)
  const save = (name, value) => writeFileSync(path(name), JSON.stringify(value))
  const catalog = Array.from({ length: 12 }, (_, i) => ({ sources: ['https://anilist.co/anime/' + (i + 1)], title: 'Original ' + i }))
  save('anime', catalog)
  save('bgm', { items: [{ title: 'Title' }] })
  save('anilist', [])
  writeFileSync(path('ids'), '1,2,3')
  const build = () => {
    const snapshot = sql.prepare(`SELECT (SELECT updated_at FROM metadata_stats WHERE id=1) AS imported_at,
      (SELECT count(*) FROM entries) AS entry_count,
      (SELECT json_group_array(anilist_id) FROM anime_metadata) AS catalog_ids`).get()
    save('snapshot', [{ results: [snapshot] }])
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/build-metadata.ts', '--state', path('state'),
      '--out', path('out'), '--anime-db', path('anime'), '--bangumi-db', path('bgm'), '--anilist', path('anilist'),
      '--seadex-ids', path('ids'), '--missing-anilist-ids', path('missing'), '--d1-snapshot', path('snapshot')], { stdio: 'pipe' })
    return readFileSync(path('out'), 'utf8')
  }
  sql.exec(build())
  assert.equal(build(), '')
  catalog[0].title = "New 'Title'"
  save('anime', catalog)
  const updates = build()
  assert.equal(updates.match(/INSERT INTO anime_metadata[(]/g).length, 1)
  // The previous build was never committed to D1.
  assert.equal(build().match(/INSERT INTO anime_metadata[(]/g).length, 12)
  sql.exec(updates)
  assert.equal(sql.prepare("SELECT count(*) n FROM anime_metadata_fts WHERE anime_metadata_fts MATCH 'new'").get().n, 1)
  sql.exec(build())
  sql.exec('DELETE FROM anime_metadata WHERE anilist_id=3')
  sql.exec(build())
  assert.equal(sql.prepare('SELECT count(*) n FROM anime_metadata').get().n, 12)
  writeFileSync(path('state'), '{broken')
  sql.exec(build())
  assert.equal(build(), '')
  save('anime', catalog.slice(0, 2))
  assert.throws(build, /Refusing/)
  save('anime', catalog)
  writeFileSync(path('ids'), '')
  assert.throws(build, /Refusing/)
})
