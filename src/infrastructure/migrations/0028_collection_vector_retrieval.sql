CREATE SCHEMA IF NOT EXISTS collections;

CREATE TABLE collections.collections (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  description text,
  current_revision integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE collections.collection_revisions (
  id uuid PRIMARY KEY,
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  revision_number integer NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (collection_id, revision_number)
);

CREATE TABLE collections.collection_memberships (
  id uuid PRIMARY KEY,
  membership_identity_id uuid NOT NULL,
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  collection_revision_id uuid NOT NULL REFERENCES collections.collection_revisions(id) ON DELETE CASCADE,
  document_revision_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  chunk_set_artifact_id uuid REFERENCES artifacts.artifacts(id),
  embedding_set_artifact_id uuid REFERENCES artifacts.artifacts(id),
  added_at timestamptz NOT NULL,
  UNIQUE (collection_revision_id, document_revision_id),
  UNIQUE (collection_revision_id, membership_identity_id)
);

CREATE TABLE collections.index_generations (
  id uuid PRIMARY KEY,
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  collection_revision_id uuid NOT NULL REFERENCES collections.collection_revisions(id) ON DELETE CASCADE,
  generation_number integer NOT NULL,
  embedding_space_id text NOT NULL,
  embedding_space jsonb NOT NULL,
  qdrant_collection_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('Building', 'Active', 'Superseded', 'Failed')),
  point_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  UNIQUE (collection_id, generation_number)
);

CREATE TABLE collections.active_index_bindings (
  collection_id uuid PRIMARY KEY REFERENCES collections.collections(id) ON DELETE CASCADE,
  index_generation_id uuid NOT NULL REFERENCES collections.index_generations(id) ON DELETE RESTRICT,
  binding_version integer NOT NULL DEFAULT 1,
  bound_at timestamptz NOT NULL
);

CREATE TABLE collections.retrieval_traces (
  id uuid PRIMARY KEY,
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  collection_revision_id uuid NOT NULL REFERENCES collections.collection_revisions(id) ON DELETE CASCADE,
  index_generation_id uuid NOT NULL REFERENCES collections.index_generations(id) ON DELETE RESTRICT,
  embedding_space_id text NOT NULL,
  query_text text NOT NULL,
  hit_count integer NOT NULL,
  hits jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts.collection_provenance (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts(id),
  collection_id uuid NOT NULL REFERENCES collections.collections(id) ON DELETE CASCADE,
  document_revision_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  artifact_kind text NOT NULL CHECK (artifact_kind IN ('ChunkSet', 'EmbeddingSet')),
  created_at timestamptz NOT NULL
);

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY[
         'CreateCollection',
         'GetCollection',
         'AddDocumentToCollection',
         'RebuildCollectionIndex',
         'SearchCollection'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL
   AND grant_record.granted_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY[
         'CreateCollection',
         'GetCollection',
         'AddDocumentToCollection',
         'RebuildCollectionIndex',
         'SearchCollection'
       ]) AS action
   )
 WHERE channel_kind = 'web'
   AND display_name LIKE 'Local Web (%)'
   AND revoked_at IS NULL
   AND channel_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY[
         'CreateCollection',
         'GetCollection',
         'AddDocumentToCollection',
         'RebuildCollectionIndex',
         'SearchCollection'
       ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.display_name LIKE 'Local Web (%)'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['StartOperationRun', 'GetOperationRun', 'GetClientCapabilities'];
