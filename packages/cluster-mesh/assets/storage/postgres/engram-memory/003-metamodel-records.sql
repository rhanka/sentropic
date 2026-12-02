CREATE INDEX IF NOT EXISTS memory_metamodel_record_lookup ON __MEMORY_SCHEMA__.memory_entries (
  scope_key,
  ((entry_key::jsonb) ->> 0),
  ((entry_key::jsonb) ->> 1),
  ((entry_key::jsonb) ->> 2),
  ((entry_key::jsonb) ->> 3),
  ((entry_key::jsonb) ->> 4),
  ((entry_key::jsonb) ->> 5)
) WHERE map_kind = 'record';
