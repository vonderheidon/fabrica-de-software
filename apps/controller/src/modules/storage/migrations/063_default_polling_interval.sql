-- O intervalo padrão de leitura do GitHub passou de 15 s para 30 s. Valores personalizados permanecem.
UPDATE factory_settings
SET time_defaults_json = json_set(time_defaults_json, '$.pollingIntervalMs', 30000)
WHERE json_extract(time_defaults_json, '$.pollingIntervalMs') = 15000;
