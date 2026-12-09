-- Ajustes da issue: modo de entrega, perfis (por referência, sempre a versão mais recente), branch de entrega e orientação.
-- Pertencem ao projeto, sobrevivem ao fechamento da issue e saem com a exclusão do projeto.
CREATE TABLE issue_settings (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  issue_id TEXT NOT NULL CHECK(length(issue_id) > 0),
  delivery_mode TEXT CHECK(delivery_mode IS NULL OR delivery_mode IN ('icr', 'commit', 'pr')),
  implementer_profile_id TEXT REFERENCES execution_profiles(id) ON DELETE RESTRICT,
  reviewer_profile_id TEXT REFERENCES execution_profiles(id) ON DELETE RESTRICT,
  delivery_branch_json TEXT CHECK(delivery_branch_json IS NULL OR json_valid(delivery_branch_json)),
  guidance TEXT NOT NULL CHECK(length(guidance) <= 8192),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms),
  PRIMARY KEY(project_id, issue_id)
) STRICT;
