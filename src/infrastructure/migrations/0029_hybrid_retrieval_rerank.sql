-- Migration 0029: Hybrid Retrieval, Lexical Space, and Rerank Trace Support

ALTER TABLE collections.retrieval_traces
  ADD COLUMN IF NOT EXISTS lexical_space_id text,
  ADD COLUMN IF NOT EXISTS profile_id text,
  ADD COLUMN IF NOT EXISTS profile_revision text,
  ADD COLUMN IF NOT EXISTS mode text,
  ADD COLUMN IF NOT EXISTS timings jsonb,
  ADD COLUMN IF NOT EXISTS candidates jsonb,
  ADD COLUMN IF NOT EXISTS warnings jsonb;
