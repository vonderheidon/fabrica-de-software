-- Etapa durável de setup do projeto no clone (arquivos do plugin, commit local, rótulos e GitHub Project)
-- e operações de quadro reutilizadas do scaffold para associar, escolher ou criar o Project.
CREATE TABLE project_imports_setup (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operation_requests(operation_id) ON DELETE RESTRICT,
  installation_id TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(github_account_id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 256),
  repository_url TEXT NOT NULL CHECK(length(repository_url) BETWEEN 1 AND 4096),
  repository_id TEXT CHECK(repository_id IS NULL OR length(repository_id) BETWEEN 1 AND 256),
  base_branch TEXT CHECK(base_branch IS NULL OR length(base_branch) BETWEEN 1 AND 1024),
  projects_root TEXT NOT NULL CHECK(length(projects_root) BETWEEN 1 AND 4096),
  destination TEXT NOT NULL COLLATE NOCASE CHECK(length(destination) BETWEEN 1 AND 32768),
  step TEXT NOT NULL CHECK(step IN ('repository','reservation','clone','verification','registration','setup')),
  state TEXT NOT NULL CHECK(state IN ('accepted','running','awaiting_choice','completed','failed')),
  adopted INTEGER NOT NULL DEFAULT 0 CHECK(adopted IN (0,1)),
  created_directory_identity TEXT CHECK(created_directory_identity IS NULL OR length(created_directory_identity) BETWEEN 1 AND 512),
  cleanup TEXT NOT NULL DEFAULT 'not_needed' CHECK(cleanup IN ('not_needed','removed','failed')),
  diagnostic TEXT CHECK(diagnostic IS NULL OR (length(diagnostic) BETWEEN 1 AND 128 AND diagnostic NOT GLOB '*[^A-Z0-9_]*')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=created_at_ms),
  setup_files_done INTEGER NOT NULL DEFAULT 0 CHECK(setup_files_done IN (0,1)),
  setup_commit_sha TEXT CHECK(setup_commit_sha IS NULL OR (length(setup_commit_sha) IN (40,64) AND setup_commit_sha NOT GLOB '*[^0-9a-f]*')),
  setup_labels_done INTEGER NOT NULL DEFAULT 0 CHECK(setup_labels_done IN (0,1)),
  setup_board_mode TEXT CHECK(setup_board_mode IS NULL OR setup_board_mode IN ('create','associate','awaiting_choice')),
  setup_board_id TEXT CHECK(setup_board_id IS NULL OR length(setup_board_id) BETWEEN 1 AND 256),
  setup_board_owner_id TEXT CHECK(setup_board_owner_id IS NULL OR length(setup_board_owner_id) BETWEEN 1 AND 256),
  setup_board_name TEXT CHECK(setup_board_name IS NULL OR length(setup_board_name) BETWEEN 1 AND 256),
  setup_board_candidates_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(setup_board_candidates_json) AND json_type(setup_board_candidates_json)='array'),
  CHECK((project_id IS NOT NULL)=(step='setup' OR state='completed')),
  CHECK(state<>'completed' OR (diagnostic IS NULL AND step='setup')),
  CHECK(state<>'awaiting_choice' OR (diagnostic IS NULL AND step='setup' AND setup_board_mode='awaiting_choice')),
  CHECK(state<>'failed' OR diagnostic IS NOT NULL),
  CHECK(adopted=0 OR created_directory_identity IS NULL),
  CHECK(cleanup='not_needed' OR (state='failed' AND project_id IS NULL))
) STRICT;

INSERT INTO project_imports_setup(id,operation_id,installation_id,account_id,project_id,name,repository_url,repository_id,base_branch,projects_root,destination,step,state,adopted,created_directory_identity,cleanup,diagnostic,revision,created_at_ms,updated_at_ms)
SELECT id,operation_id,installation_id,account_id,project_id,name,repository_url,repository_id,base_branch,projects_root,destination,
  CASE WHEN state='completed' AND step='registration' THEN 'setup' ELSE step END,
  state,adopted,created_directory_identity,cleanup,diagnostic,revision,created_at_ms,updated_at_ms
FROM project_imports ORDER BY rowid;

DROP TABLE project_imports;
ALTER TABLE project_imports_setup RENAME TO project_imports;

CREATE INDEX project_imports_project ON project_imports(project_id);

CREATE UNIQUE INDEX project_imports_active_destination ON project_imports(destination) WHERE state IN ('accepted','running','awaiting_choice');

CREATE TRIGGER project_import_identity BEFORE UPDATE ON project_imports
WHEN NEW.id<>OLD.id OR NEW.operation_id<>OLD.operation_id OR NEW.installation_id<>OLD.installation_id
  OR NEW.account_id IS NOT OLD.account_id OR NEW.name<>OLD.name OR NEW.repository_url<>OLD.repository_url
  OR NEW.projects_root<>OLD.projects_root OR NEW.destination<>OLD.destination OR NEW.created_at_ms<>OLD.created_at_ms
  OR NEW.revision<>OLD.revision+1
  OR (OLD.created_directory_identity IS NOT NULL AND NEW.created_directory_identity IS NOT OLD.created_directory_identity)
  OR (OLD.project_id IS NOT NULL AND NEW.project_id IS NOT OLD.project_id)
  OR (OLD.setup_commit_sha IS NOT NULL AND NEW.setup_commit_sha IS NOT OLD.setup_commit_sha)
  OR OLD.state='completed'
  OR (OLD.state='failed' AND (NEW.state<>'failed' OR OLD.cleanup<>'failed' OR NEW.cleanup NOT IN ('removed','failed')
    OR NEW.step<>OLD.step OR NEW.diagnostic IS NOT OLD.diagnostic OR NEW.project_id IS NOT OLD.project_id
    OR NEW.repository_id IS NOT OLD.repository_id OR NEW.base_branch IS NOT OLD.base_branch OR NEW.adopted<>OLD.adopted))
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PROJECT_IMPORT'); END;

CREATE TRIGGER project_import_delete_authorized BEFORE DELETE ON project_imports
WHEN factory_project_deletion_row_allowed('project_imports',json_array(OLD.id),
  (SELECT json_object('operation_id',operation_id,'project_id',project_id,'worker_generation',worker_generation,
    'worker_token',worker_token,'state',state) FROM project_deletions WHERE operation_id=factory_project_deletion_operation())) IS NOT 1
BEGIN SELECT RAISE(ABORT,'PROJECT_DELETION_AUTHORIZATION_REQUIRED'); END;

CREATE TABLE project_import_board_operations (
  operation_id TEXT PRIMARY KEY REFERENCES operation_requests(operation_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  import_id TEXT NOT NULL REFERENCES project_imports(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('create_board','configure_status','link_repository','configure_view','verify_board')),
  scope_key TEXT NOT NULL CHECK(length(scope_key) BETWEEN 1 AND 512),
  state TEXT NOT NULL CHECK(state IN ('not_started','running','confirmed','failed_known','unknown')),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  authorization_json TEXT NOT NULL CHECK(json_valid(authorization_json) AND json_type(authorization_json)='object' AND json_extract(authorization_json,'$.formatVersion')=1),
  expected_identity_json TEXT NOT NULL CHECK(json_valid(expected_identity_json) AND json_type(expected_identity_json)='object' AND json_extract(expected_identity_json,'$.formatVersion')=1),
  receipt_json TEXT CHECK(receipt_json IS NULL OR (json_valid(receipt_json) AND json_type(receipt_json)='object' AND json_extract(receipt_json,'$.formatVersion')=1)),
  reason TEXT CHECK(reason IS NULL OR length(reason)<=2048),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  sent_at_ms INTEGER CHECK(sent_at_ms IS NULL OR sent_at_ms>=created_at_ms),
  confirmed_at_ms INTEGER CHECK(confirmed_at_ms IS NULL OR confirmed_at_ms>=created_at_ms),
  CHECK((state='confirmed')=(receipt_json IS NOT NULL)),
  CHECK((state='confirmed')=(confirmed_at_ms IS NOT NULL)),
  UNIQUE(import_id,kind,scope_key)
) STRICT;

CREATE INDEX project_import_board_operations_state ON project_import_board_operations(import_id,state);

CREATE TRIGGER project_import_board_operation_identity BEFORE UPDATE ON project_import_board_operations
WHEN NEW.operation_id<>OLD.operation_id OR NEW.import_id<>OLD.import_id OR NEW.kind<>OLD.kind OR NEW.scope_key<>OLD.scope_key
  OR NEW.request_hash<>OLD.request_hash OR NEW.authorization_json<>OLD.authorization_json
  OR NEW.expected_identity_json<>OLD.expected_identity_json OR NEW.created_at_ms<>OLD.created_at_ms
  OR NEW.revision<>OLD.revision+1 OR OLD.state IN ('confirmed','failed_known')
  OR (OLD.sent_at_ms IS NOT NULL AND NEW.sent_at_ms IS NOT OLD.sent_at_ms)
  OR (OLD.state='unknown' AND NEW.state<>'confirmed')
  OR (OLD.state='not_started' AND NEW.state<>'running')
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PROJECT_IMPORT_BOARD_OPERATION'); END;

CREATE TRIGGER project_import_board_operation_delete BEFORE DELETE ON project_import_board_operations
WHEN factory_project_deletion_row_allowed('project_import_board_operations',json_array(OLD.operation_id),
  (SELECT json_object('operation_id',operation_id,'project_id',project_id,'worker_generation',worker_generation,
    'worker_token',worker_token,'state',state) FROM project_deletions WHERE operation_id=factory_project_deletion_operation())) IS NOT 1
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PROJECT_IMPORT_BOARD_OPERATION'); END;
