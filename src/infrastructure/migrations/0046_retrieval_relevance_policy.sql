-- Preserve explicit search abstention settings alongside the original stage scores.
-- NULL on historical/default traces means no relevance threshold was requested.
ALTER TABLE collections.retrieval_traces
  ADD COLUMN relevance_policy jsonb;
