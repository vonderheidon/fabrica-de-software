# Acesso de manutenção ao Maestri (Wire)

Ferramenta de desenvolvimento para consultar o Maestri e enviar comandos a terminais a partir de um shell externo. Não faz parte do produto e não comprova a conexão nativa da fábrica.

Requer PowerShell 7, `curl.exe` e um dispositivo pareado no Maestri. Os helpers `scripts/wire-request.ps1` (HTTPS GET/POST) e `scripts/wire-terminal.ps1` (WSS, captura ANSI e teclas) leem a credencial protegida pelo Windows e verificam o pin do certificado. Execute com a mesma conta e máquina do pareamento e mantenha credencial e token fora do repositório, comandos, logs e evidências.

Na raiz do repositório:

```powershell
$request = (Resolve-Path './scripts/wire-request.ps1').Path
$stream = (Resolve-Path './scripts/wire-terminal.ps1').Path
$auth = @{ CredentialPath = (Join-Path $env:LOCALAPPDATA 'NovaFabricaSoftware\validation\maestri-wire.xml') }
$workspaces = (& $request @auth -Route '/api/workspaces' | ConvertFrom-Json).workspaces
$workspaces | Select-Object id, name
# Selecione o workspace confirmado, sem presumir o primeiro da lista.
$feed = & $request @auth -Route "/api/workspaces/$workspaceId/feed" | ConvertFrom-Json
$terminals = @($feed.items | Where-Object kind -eq 'terminal' | ForEach-Object terminal)
$terminals | Select-Object id, name, isRunning, isActive, needsAttention, preview
```

- Capturar a tela: `& $stream @auth -TerminalId $terminalId -Seconds 3 -OutputPath <arquivo.ansi>`.
- Enviar texto ao processo atual (shell ou OMP): `& $request @auth -Method POST -Route "/api/terminals/$terminalId/prompt" -Body (@{ text = $texto } | ConvertTo-Json -Compress)`.
- O stream aceita `-InputText` para teclas de uma resposta autorizada.

Confirme o terminal e o prompt livre no feed antes de enviar comandos e preserve terminais ocupados. Após timeout, consulte feed e tela antes de repetir efeitos; ACK de parada não comprova término físico. Ausência de `MAESTRI_PIPE` no shell externo não indica que o Wire esteja indisponível.

Em erro 401/403, confira a autorização do dispositivo. Em falha de pin, confira a chave nas configurações Wire do Maestri, sem desabilitar a verificação. Sem credencial válida, refaça o pareamento pela interface do Maestri.

## Terminais pelo CLI `maestri`

De um terminal com Maestro ligado, o CLI `maestri` cria e reinicia terminais no canvas sem a interface:

- **Reiniciar um terminal no lugar:** `maestri recruit "<nome>" --preset "<preset>" --replace "<nome>"`. Reinicia o processo e mantém o nó, as conexões, a posição e a configuração de **Editar Terminal → Detalhes**, inclusive "Executa em: Contêiner Docker". É assim que se reabre um terminal-âncora depois que o contêiner dele foi recriado, por exemplo o `Homolog` depois de `docker compose -f compose.homolog.yaml up -d --build`. O contêiner precisa estar de pé com o mesmo nome.
- **Terminal com Maestro ligado:** `maestri preset create "<preset>" --maestro on` cria um preset de shell com Maestro, exigido pelo terminal-âncora. Depois, `maestri recruit "<nome>" --preset "<preset>"` cria o terminal.
- **Limite:** nem o CLI nem o Wire configuram o ambiente de um terminal ou de um workspace, porque o Wire só copia o ambiente de um workspace existente. Apontar um terminal para um contêiner novo exige, uma vez, **Editar Terminal → Detalhes** na interface. Um `docker exec` comum não serve como âncora, porque não tem a conexão Bridge nem o CLI `maestri`.
- **Cuidado:** `maestri ask "<nome>" --raw '\x03'` manda Ctrl+C ao processo do terminal. Num terminal-âncora, isso encerra o controlador que roda nele.
