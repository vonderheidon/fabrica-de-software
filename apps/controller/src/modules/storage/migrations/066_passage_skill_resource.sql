-- Registra a referência da skill entregue (nome, plugin, caminho e sha256) junto à passagem, de forma imutável.
ALTER TABLE passages ADD COLUMN skill_resource_json TEXT CHECK(skill_resource_json IS NULL OR json_valid(skill_resource_json));

CREATE TRIGGER passage_skill_resource_immutable BEFORE UPDATE OF skill_resource_json ON passages WHEN OLD.skill_resource_json IS NOT NULL
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RECORD'); END;
