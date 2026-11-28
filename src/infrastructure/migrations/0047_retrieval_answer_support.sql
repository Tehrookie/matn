-- Historical traces have no recorded answer-support contract. Do not backfill them.
ALTER TABLE collections.retrieval_traces ADD COLUMN answer_support jsonb;
ALTER TABLE collections.retrieval_traces ADD CONSTRAINT retrieval_answer_support_contract
  CHECK (answer_support IS NULL OR answer_support = '{"revision":"retrieval-answer-support-v1","status":"Unverified","reason":"No answer-verification Capability executed"}'::jsonb);
