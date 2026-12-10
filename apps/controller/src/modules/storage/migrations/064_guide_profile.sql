-- Perfil de execução do papel Guia: a restrição do tipo do perfil passa a aceitar 'guide'.
-- O SQLite não altera uma restrição CHECK no lugar: a tabela é recriada com os mesmos dados (procedimento de 12 passos do
-- SQLite). O executor roda esta migração com as chaves estrangeiras desligadas e confere foreign_key_check ao final, de modo
-- que as tabelas filhas (versões de projeto e ajustes da issue) continuam apontando para execution_profiles.
CREATE TABLE execution_profiles_guide (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(trim(name)) > 0),
  profile_type TEXT NOT NULL CHECK(profile_type IN ('implementer', 'reviewer', 'guide')),
  name_key TEXT NOT NULL CHECK(length(trim(name_key)) > 0),
  executor TEXT NOT NULL CHECK(executor = 'maestri-omp'),
  provider TEXT NOT NULL CHECK(length(trim(provider)) > 0),
  model TEXT NOT NULL CHECK(length(trim(model)) > 0),
  effort TEXT CHECK(effort IS NULL OR length(trim(effort)) > 0),
  guidance TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms),
  deleted_at_ms INTEGER CHECK(deleted_at_ms IS NULL OR deleted_at_ms >= created_at_ms),
  composition_version INTEGER CHECK(composition_version IS NULL OR composition_version = 1)
) STRICT;

INSERT INTO execution_profiles_guide(id, name, profile_type, name_key, executor, provider, model, effort, guidance, revision, created_at_ms, updated_at_ms, deleted_at_ms, composition_version)
SELECT id, name, profile_type, name_key, executor, provider, model, effort, guidance, revision, created_at_ms, updated_at_ms, deleted_at_ms, composition_version
FROM execution_profiles ORDER BY rowid;

DROP TABLE execution_profiles;
ALTER TABLE execution_profiles_guide RENAME TO execution_profiles;

CREATE UNIQUE INDEX execution_profiles_live_name
  ON execution_profiles(name_key)
  WHERE deleted_at_ms IS NULL;

CREATE TRIGGER execution_profiles_lifecycle_insert_valid
BEFORE INSERT ON execution_profiles
WHEN NEW.profile_type IS NULL OR NEW.name_key IS NULL OR length(trim(NEW.name_key)) = 0
  OR NEW.deleted_at_ms IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'PROFILE_DATA_INVALID');
END;

CREATE TRIGGER execution_profiles_lifecycle_update_valid
BEFORE UPDATE ON execution_profiles
WHEN NEW.id <> OLD.id OR NEW.created_at_ms <> OLD.created_at_ms
  OR NEW.profile_type IS NULL OR NEW.profile_type NOT IN ('implementer', 'reviewer', 'guide')
  OR NEW.name_key IS NULL OR length(trim(NEW.name_key)) = 0
  OR NEW.updated_at_ms < OLD.updated_at_ms OR NEW.revision <> OLD.revision + 1
  OR (OLD.deleted_at_ms IS NOT NULL AND NEW.deleted_at_ms IS NOT OLD.deleted_at_ms)
  OR (OLD.deleted_at_ms IS NULL AND NEW.deleted_at_ms IS NOT NULL AND NEW.deleted_at_ms < OLD.created_at_ms)
BEGIN
  SELECT RAISE(ABORT, 'PROFILE_DATA_INVALID');
END;

CREATE TRIGGER execution_profiles_physical_delete_forbidden
BEFORE DELETE ON execution_profiles
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_RECORD');
END;
