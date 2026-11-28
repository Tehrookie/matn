import type { IngestionRequestRecord } from "../ingestion/service.js";

export interface IngestionRequestRow {
  id: string;
  resource_version: string;
  client_identity_id: string;
  status: IngestionRequestRecord["status"];
  original_name: string;
  declared_media_type: string;
  expected_size_bytes: string | null;
  expected_sha256: string | null;
  quarantine_key: string;
  source_url_sha256: string | null;
  actual_size_bytes: string | null;
  actual_sha256: string | null;
  detected_media_type: string | null;
  rejection_code: string | null;
  artifact_id: string | null;
  content_descriptor_id: string | null;
  created_at: Date;
}

export const ingestionRequestColumns = `id, resource_version, client_identity_id, status, original_name,
  declared_media_type, expected_size_bytes, expected_sha256, quarantine_key, source_url_sha256,
  actual_size_bytes, actual_sha256, detected_media_type, rejection_code, artifact_id,
  content_descriptor_id, created_at`;

export function toIngestionRequestRecord(row: IngestionRequestRow): IngestionRequestRecord {
  return {
    id: row.id,
    resourceVersion: Number(row.resource_version),
    clientIdentityId: row.client_identity_id,
    status: row.status,
    originalName: row.original_name,
    declaredMediaType: row.declared_media_type,
    quarantineKey: row.quarantine_key,
    createdAt: row.created_at,
    ...(row.expected_size_bytes === null ? {} : { expectedSizeBytes: Number(row.expected_size_bytes) }),
    ...(row.expected_sha256 === null ? {} : { expectedSha256: row.expected_sha256 }),
    ...(row.source_url_sha256 === null ? {} : { sourceUrlSha256: row.source_url_sha256 }),
    ...(row.actual_size_bytes === null || row.actual_sha256 === null || row.detected_media_type === null
      ? {}
      : { inspection: {
        sizeBytes: Number(row.actual_size_bytes),
        sha256: row.actual_sha256,
        mediaType: row.detected_media_type,
      } }),
    ...(row.rejection_code === null ? {} : { rejectionCode: row.rejection_code }),
    ...(row.artifact_id === null ? {} : { artifactId: row.artifact_id }),
    ...(row.content_descriptor_id === null ? {} : { contentDescriptorId: row.content_descriptor_id }),
  };
}
