-- The baseline in 0001 already includes aliases. Preserve its column order for
-- positional INSERTs in historical D1 exports, and verify the baseline here.
SELECT aliases FROM anime_metadata LIMIT 0;
