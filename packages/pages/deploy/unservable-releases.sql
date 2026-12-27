-- Counts the published releases that the streamed reader would answer with 404, in whole or for some files.
-- Reads only. Expected: every count but the first is 0. A manifest that is not JSON stops the query with an error.
SELECT count(*)::int AS releases,
  count(*) FILTER (WHERE jsonb_typeof(manifest -> 'files') IS DISTINCT FROM 'array')::int AS without_files,
  count(*) FILTER (WHERE EXISTS (
    SELECT FROM jsonb_array_elements(CASE jsonb_typeof(manifest -> 'files') WHEN 'array' THEN manifest -> 'files' ELSE '[]' END) AS file
    WHERE CASE jsonb_typeof(file -> 'size') WHEN 'number'
      THEN (file ->> 'size')::numeric < 0 OR (file ->> 'size')::numeric % 1 <> 0 ELSE true END))::int AS without_valid_size,
  count(*) FILTER (WHERE NOT isfinite(created_at) OR created_at < '0001-01-01T00:00:00Z'
    OR created_at >= '9999-12-31T23:59:59.999Z')::int AS without_date,
  count(*) FILTER (WHERE manifest ->> 'publicationMode' = 'pinned')::int AS pinned
FROM (SELECT created_at, manifest::jsonb AS manifest FROM artifacts.releases WHERE state = 'ready') AS published;
