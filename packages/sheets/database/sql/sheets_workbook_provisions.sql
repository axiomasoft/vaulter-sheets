CREATE TABLE v_sheets_workbook_provisions (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    tenant_id varchar(64) NOT NULL,
    project_scope text NOT NULL CHECK (octet_length(project_scope) BETWEEN 1 AND 255),
    subject_type text NOT NULL CHECK (octet_length(subject_type) BETWEEN 1 AND 120),
    subject_id varchar(64) NOT NULL,
    request_key text NOT NULL CHECK (octet_length(request_key) BETWEEN 1 AND 255),
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    kind text NOT NULL CHECK (kind IN ('import','template')),
    target_drive_id text NOT NULL CHECK (octet_length(target_drive_id) BETWEEN 1 AND 255),
    parent_node_id text,
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 255),
    source_node_id text NOT NULL CHECK (octet_length(source_node_id) BETWEEN 1 AND 255),
    template_revision_id text,
    source_blob_id uuid REFERENCES v_blobs(id) ON DELETE RESTRICT,
    state text NOT NULL CHECK (state IN ('processing','succeeded','failed')),
    created_node_id text,
    created_document_id uuid REFERENCES v_documents(id) ON DELETE SET NULL,
    report jsonb,
    error_code text,
    lease_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    keep_until timestamptz NOT NULL,
    UNIQUE (tenant_id, project_scope, subject_type, subject_id, request_key),
    CHECK ((state = 'succeeded') = (created_node_id IS NOT NULL)),
    CHECK ((state = 'failed') = (error_code IS NOT NULL)),
    CHECK ((state IN ('succeeded','failed')) = (finished_at IS NOT NULL)),
    CHECK (keep_until >= created_at)
);
CREATE INDEX v_sheets_provisions_source_blob_fk_idx ON v_sheets_workbook_provisions (source_blob_id);
CREATE INDEX v_sheets_provisions_created_doc_fk_idx ON v_sheets_workbook_provisions (created_document_id);
CREATE INDEX v_sheets_provisions_gc_idx ON v_sheets_workbook_provisions (keep_until);
CREATE INDEX v_sheets_provisions_stale_idx ON v_sheets_workbook_provisions (state, lease_until);
