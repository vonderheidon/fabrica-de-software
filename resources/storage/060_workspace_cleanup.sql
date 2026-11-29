-- Limpeza do ambiente: the project default, and the outcome of the automatic cleanup of each attempt.
-- NULL means no automatic cleanup ran for the attempt; a pending cleanup keeps the reason the operator must resolve.
ALTER TABLE project_revisions ADD COLUMN cleanup_workspace INTEGER NOT NULL DEFAULT 0 CHECK(cleanup_workspace IN (0,1));
ALTER TABLE attempts ADD COLUMN workspace_cleanup TEXT CHECK(workspace_cleanup IS NULL OR workspace_cleanup IN ('completed','pending'));
ALTER TABLE attempts ADD COLUMN workspace_cleanup_reason TEXT CHECK(workspace_cleanup_reason IS NULL OR
  (length(workspace_cleanup_reason) BETWEEN 1 AND 128 AND workspace_cleanup_reason NOT GLOB '*[^A-Z0-9_]*'));
