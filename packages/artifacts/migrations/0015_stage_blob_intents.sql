-- Allow `stage-blob` intents in artifacts.object_intents (additive constraint widening).
ALTER TABLE artifacts.object_intents
  DROP CONSTRAINT IF EXISTS object_intents_kind_check,
  ADD CONSTRAINT object_intents_kind_check
    CHECK (kind IN ('commit-release', 'delete-blob', 'promote-release', 'stage-blob'));
