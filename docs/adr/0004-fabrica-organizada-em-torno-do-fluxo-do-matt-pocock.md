# A Fábrica é organizada em torno do fluxo de skills do Matt Pocock

A Fábrica existe para otimizar e facilitar o uso do fluxo de skills do Matt Pocock (`/grill-with-docs`, `/wayfinder`, `/triage`, `/to-spec`, `/to-tickets`, `/implement`), e não para ser uma ferramenta genérica de agentes. Por isso as convenções dessas skills são as convenções da Fábrica:
- os rótulos de triagem e do wayfinder decidem onde cada issue aparece e se ela roda na esteira (só `ready-for-agent` roda);
- a spec agrupa os tickets e não roda;
- o clone e o scaffold deixam o projeto configurado como o `/setup-matt-pocock-skills` deixaria;
- os papéis chamam as skills pelo nome (ADR-0003).

Quando uma decisão de produto ficar em dúvida, vale a opção que torna esse fluxo mais fácil.

## Considered Options

- **Ferramenta genérica, que trata as issues só pelo formato do corpo**: rejeitada. Era o comportamento anterior. Mostrava mapas e tickets de decisão como trabalho de implementação incompleto e não sabia nada de triagem.
