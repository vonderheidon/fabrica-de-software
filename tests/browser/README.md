# Regressões do primeiro acesso

Execute `npm.cmd run build`, reinicie o controller pelo host autorizado e abra a aplicação no Playwright MCP. Com a página no endereço da fábrica, execute `browser_run_code_unsafe` com `filename: 'tests/browser/onboarding-regressions.playwright.js'` (ou o caminho absoluto do arquivo).

O script usa a configuração consultada como base para respostas controladas no navegador. Não grava perfis, pasta ou vínculo de conta. O catálogo é fictício e não chama providers.

| Caso | Ação | Resultado exigido |
| --- | --- | --- |
| REG-01 | Com GitHub já confirmado, voltar à primeira etapa e clicar em Continuar para a pasta sem verificar GitHub novamente | Etapa da pasta abre sem uma nova consulta ao GitHub |
| REG-04 | Com pasta confirmada, clicar em Continuar para os perfis | Formulário de Implementador abre |
| REG-05 | Digitar Nome em várias alterações; selecionar Provider, Modelo e Esforço; digitar Orientações em várias alterações | Formulário permanece visível, valores são preservados e não há exceção JavaScript |
| REG-06 | Trocar para provider incompatível e escolher modelo sem esforço | Modelo incompatível é limpo, esforço fica vazio e Nome/Orientações são preservados |

REG-01, REG-04, REG-05 e REG-06 são verificados pelo script (REG-02, REG-03 e REG-07 a REG-09 eram do seletor nativo de pastas, que não existe mais: a Pasta dos projetos é fixa em `/projetos`).
