-- Migration: Add authority column to result_selections
-- Records the verified identity context from the authenticated Owner Session

ALTER TABLE experiments.result_selections
  ADD COLUMN IF NOT EXISTS authority jsonb;

-- Backfill existing rows with authority derived from selected_by
UPDATE experiments.result_selections
   SET authority = jsonb_build_object('clientIdentityId', selected_by::text)
 WHERE authority IS NULL;

-- Make authority NOT NULL after backfill
ALTER TABLE experiments.result_selections
  ALTER COLUMN authority SET NOT NULL;
