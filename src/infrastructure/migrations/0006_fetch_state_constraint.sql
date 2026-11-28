ALTER TABLE ingestion.requests
  DROP CONSTRAINT requests_status_check,
  ADD CONSTRAINT requests_status_check
    CHECK (status IN (
      'AwaitingUpload', 'AwaitingFetch', 'Fetching', 'Uploaded', 'Accepted', 'Rejected'
    ));

ALTER TABLE ingestion.requests
  DROP CONSTRAINT fetch_request_source_check,
  ADD CONSTRAINT fetch_request_source_check
    CHECK (status NOT IN ('AwaitingFetch', 'Fetching') OR source_url_sha256 IS NOT NULL);
