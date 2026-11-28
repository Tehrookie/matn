-- Migration 0037: document and OCR Acceptance Corpus (T33)
--
-- A Corpus Revision is an exported, fingerprinted declaration. What is durable here is only
-- what an installation adds to it: the verified binding between a declared case and the
-- ingested document, the measured Corpus Report, and the Owner's Case Adjudications.

CREATE TABLE experiments.corpus_case_materializations (
  corpus_id text NOT NULL,
  case_id text NOT NULL,
  case_revision integer NOT NULL CHECK (case_revision > 0),
  input_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  media_type text NOT NULL,
  authority jsonb NOT NULL CHECK (jsonb_typeof(authority) = 'object'),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (corpus_id, case_id, case_revision)
);

CREATE TABLE experiments.corpus_reports (
  id uuid PRIMARY KEY,
  corpus_id text NOT NULL,
  corpus_revision text NOT NULL,
  corpus_fingerprint text NOT NULL CHECK (corpus_fingerprint ~ '^[a-f0-9]{64}$'),
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id),
  status text NOT NULL CHECK (status IN ('Draft', 'Published')),
  verdict text NOT NULL CHECK (verdict IN ('Valid', 'Invalid', 'InsufficientCoverage', 'NeedsHumanReview')),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  authority jsonb NOT NULL CHECK (jsonb_typeof(authority) = 'object'),
  created_at timestamptz NOT NULL,
  published_at timestamptz,
  review jsonb CHECK (review IS NULL OR jsonb_typeof(review) = 'object'),
  CONSTRAINT corpus_report_publication_review CHECK (
    (status = 'Draft' AND published_at IS NULL AND review IS NULL)
    OR (status = 'Published' AND published_at IS NOT NULL AND review IS NOT NULL)
  )
);

CREATE TABLE experiments.case_adjudications (
  id uuid PRIMARY KEY,
  report_id uuid NOT NULL REFERENCES experiments.corpus_reports(id),
  corpus_id text NOT NULL,
  case_id text NOT NULL,
  case_revision integer NOT NULL CHECK (case_revision > 0),
  supersedes_id uuid REFERENCES experiments.case_adjudications(id),
  adjudication jsonb NOT NULL CHECK (jsonb_typeof(adjudication) = 'object'),
  created_at timestamptz NOT NULL
);

CREATE INDEX idx_corpus_materializations_case
  ON experiments.corpus_case_materializations (corpus_id, case_id);
CREATE INDEX idx_corpus_reports_revision
  ON experiments.corpus_reports (corpus_id, corpus_revision);
CREATE INDEX idx_case_adjudications_report
  ON experiments.case_adjudications (report_id);

-- A published Corpus Report is calibration evidence for a Promotion Proposal, so its verdict
-- and every number in it stop being editable the moment it is published. Publication is the
-- only permitted transition, and it only moves the status column: the measured report body
-- is never rewritten, so `report.status` in the stored jsonb stays `Draft` by construction.
CREATE FUNCTION experiments.reject_published_corpus_report_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'Published' THEN
      RAISE EXCEPTION 'a published Corpus Report is immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'Published' THEN
    RAISE EXCEPTION 'a published Corpus Report is immutable';
  END IF;
  IF NEW.status <> 'Published' OR NEW.review IS NULL OR NEW.published_at IS NULL
     OR OLD.review IS NOT NULL OR OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'publication requires one pinned review';
  END IF;
  IF NEW.corpus_id <> OLD.corpus_id OR NEW.corpus_revision <> OLD.corpus_revision
     OR NEW.corpus_fingerprint <> OLD.corpus_fingerprint OR NEW.experiment_id <> OLD.experiment_id
     OR NEW.verdict <> OLD.verdict OR NEW.report <> OLD.report THEN
    RAISE EXCEPTION 'a measured Corpus Report is append only';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER immutable_published_corpus_reports BEFORE UPDATE OR DELETE
  ON experiments.corpus_reports FOR EACH ROW
  EXECUTE FUNCTION experiments.reject_published_corpus_report_change();

-- An anomaly is adjudicated by appending a decision. Rewriting or deleting an earlier
-- decision would let a later report claim an anomaly was already explained.
CREATE FUNCTION experiments.reject_case_adjudication_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Case Adjudication history is append only';
END;
$$;
CREATE TRIGGER immutable_case_adjudications BEFORE UPDATE OR DELETE
  ON experiments.case_adjudications FOR EACH ROW
  EXECUTE FUNCTION experiments.reject_case_adjudication_change();

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
       'RegisterCorpusCase', 'GetCorpusRevision', 'CreateCorpusReport',
       'GetCorpusReport', 'PublishCorpusReport', 'RecordCaseAdjudication'
     ]) AS action)
 WHERE 'StartExperiment' = ANY(channel_actions);

UPDATE security.authorization_grants
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
       'RegisterCorpusCase', 'GetCorpusRevision', 'CreateCorpusReport',
       'GetCorpusReport', 'PublishCorpusReport', 'RecordCaseAdjudication'
     ]) AS action)
 WHERE 'StartExperiment' = ANY(granted_actions);

UPDATE security.authorization_policies
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
       'RegisterCorpusCase', 'GetCorpusRevision', 'CreateCorpusReport',
       'GetCorpusReport', 'PublishCorpusReport', 'RecordCaseAdjudication'
     ]) AS action)
 WHERE 'StartExperiment' = ANY(allowed_actions);
