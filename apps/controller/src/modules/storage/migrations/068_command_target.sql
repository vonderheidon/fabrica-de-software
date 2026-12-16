-- Registra a issue (id e número) e o destino do comando do operador sobre um card, para o Histórico dizer qual issue o comando afetou. Nulo: toda outra operação e os comandos gravados antes desta migração.
ALTER TABLE operation_requests ADD COLUMN command_target_json TEXT CHECK(command_target_json IS NULL OR (json_valid(command_target_json) AND json_type(command_target_json)='object'));
