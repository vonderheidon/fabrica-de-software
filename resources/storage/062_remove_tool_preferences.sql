-- Git, gh, OMP e Maestri têm caminhos fixos na imagem: o caminho salvo do gh e as preferências de executável saem do banco.
ALTER TABLE factory_settings DROP COLUMN gh_executable_path;
ALTER TABLE factory_settings DROP COLUMN tool_preferences_json;
