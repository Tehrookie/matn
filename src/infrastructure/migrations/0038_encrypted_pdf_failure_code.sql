ALTER TABLE execution.operation_runs
  DROP CONSTRAINT IF EXISTS operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs
  ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
    safe_error_code IS NULL OR safe_error_code IN (
      'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
      'pdf_inspection_failed', 'encrypted_input_detected', 'pdf_extraction_failed', 'ocr_failed',
      'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
      'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
      'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
      'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
      'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
      'transcription_failed'
    )
  );

ALTER TABLE execution.job_attempts
  DROP CONSTRAINT IF EXISTS job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts
  ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
    safe_error_code IS NULL OR safe_error_code IN (
      'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
      'pdf_inspection_failed', 'encrypted_input_detected', 'pdf_extraction_failed', 'ocr_failed',
      'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
      'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
      'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
      'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
      'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
      'transcription_failed'
    )
  );
