-- Stable admission order for public growing lists. Separate sequences are restored
-- with their owning tables by the existing backup/restore sequence handling.
ALTER TABLE control_plane.backups ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM control_plane.backups)
UPDATE control_plane.backups target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX backups_page_ordinal ON control_plane.backups (page_ordinal);
ALTER TABLE control_plane.restores ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM control_plane.restores)
UPDATE control_plane.restores target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX restores_page_ordinal ON control_plane.restores (page_ordinal);
ALTER TABLE security.easy_mode_grants ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM security.easy_mode_grants)
UPDATE security.easy_mode_grants target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX easy_mode_grants_page_ordinal ON security.easy_mode_grants (page_ordinal);
ALTER TABLE control_plane.owner_action_requests ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM control_plane.owner_action_requests)
UPDATE control_plane.owner_action_requests target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX owner_action_requests_page_ordinal ON control_plane.owner_action_requests (page_ordinal);
ALTER TABLE experiments.result_selections ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM experiments.result_selections)
UPDATE experiments.result_selections target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX result_selections_page_ordinal ON experiments.result_selections (page_ordinal);
ALTER TABLE experiments.selection_recommendations ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM experiments.selection_recommendations)
UPDATE experiments.selection_recommendations target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX selection_recommendations_page_ordinal ON experiments.selection_recommendations (page_ordinal);
ALTER TABLE ingestion.recovery_attempts ADD COLUMN page_ordinal bigserial NOT NULL;
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS ordinal FROM ingestion.recovery_attempts)
UPDATE ingestion.recovery_attempts target SET page_ordinal = ordered.ordinal FROM ordered WHERE target.id = ordered.id;
CREATE UNIQUE INDEX recovery_attempts_page_ordinal ON ingestion.recovery_attempts (page_ordinal);

-- Ordinals are assigned once; status/revocation updates must never move a row.
CREATE FUNCTION control_plane.keep_page_ordinal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.page_ordinal IS DISTINCT FROM OLD.page_ordinal THEN
    RAISE EXCEPTION 'list admission order is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON control_plane.backups
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON control_plane.restores
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON security.easy_mode_grants
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON control_plane.owner_action_requests
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON experiments.result_selections
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON experiments.selection_recommendations
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();
CREATE TRIGGER keep_page_ordinal BEFORE UPDATE ON ingestion.recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION control_plane.keep_page_ordinal();

CREATE INDEX result_selections_experiment_page ON experiments.result_selections (experiment_id, page_ordinal DESC);
CREATE INDEX selection_recommendations_experiment_page ON experiments.selection_recommendations (experiment_id, page_ordinal DESC);
CREATE INDEX recovery_attempts_request_page ON ingestion.recovery_attempts (ingestion_request_id, page_ordinal DESC);
CREATE INDEX owner_action_requests_status_page ON control_plane.owner_action_requests (status, page_ordinal DESC);
CREATE INDEX manual_judgments_review_page ON experiments.manual_judgments (review_id, sequence DESC);
