-- Restrict the three FTS maintenance statements to unindexed changes.
CREATE INDEX IF NOT EXISTS metadata_pending_idx ON anime_metadata(index_fingerprint)
  WHERE index_fingerprint = '';
