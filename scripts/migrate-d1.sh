#!/usr/bin/env bash
set -euo pipefail

mode="${1:---local}"
case "$mode" in
  --local|--remote) ;;
  *) echo 'Expected --local or --remote' >&2; exit 2 ;;
esac
if (( $# )); then shift; fi

# The legacy deploy pipeline managed schema 0001..0009 outside Wrangler.
# A complete dedupe index and audit schema identify that baseline. Migration
# 0010 is idempotent and can safely run once under Wrangler's own ledger.
wrangler=(npx wrangler d1)
"${wrangler[@]}" execute seadex "$mode" "$@" --command "
  CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
  );
  INSERT INTO d1_migrations(name)
  SELECT column1 FROM (VALUES
    ('0001_initial.sql'), ('0002_stats.sql'), ('0003_metadata_aliases.sql'),
    ('0004_sync_indexes.sql'), ('0005_notification_failures.sql'), ('0006_telegram_update_dedupe.sql'),
    ('0007_sync_audit.sql'), ('0008_notification_replay.sql'), ('0009_notification_dedupe.sql')
  ) WHERE NOT EXISTS (SELECT 1 FROM d1_migrations)
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE name='notification_outbox_dedupe_idx')
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE name='sync_diffs');"
"${wrangler[@]}" migrations apply seadex "$mode" "$@"
