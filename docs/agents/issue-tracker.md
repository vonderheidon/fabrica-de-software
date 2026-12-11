# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>` (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by` (open blockers only; 0 means startable). `gh issue view <n> --json blockedBy` also lists closed blockers, so filter it: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: post the explanation with `gh issue comment <number> --body "..."`, then `gh issue close <number>`. On an already-closed issue, `gh issue close --comment` drops the comment and still exits 0.

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

File issues only into the user's own repo. Never file into `mattpocock/skills` (the repo these skills come from) unless the user owns it. In a fork, `gh` can default to the upstream parent, so before the first `gh issue create` of a session, check the target with `gh repo view --json nameWithOwner` and confirm it with the user if it is not their repo.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number>`, then `gh pr view <number> --comments` (off a TTY, `--comments` prints only the comments, not the body), and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: list the map's open sub-issues with no assignee and no open blocker, in map order; the first wins. `gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`. Without sub-issues, read the children from the map's task list instead, and drop any with an assignee or an open issue in its `Blocked by` line.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.

## Ciclo de vida dos tickets

Usado por `/to-tickets`, `/implement`, `/implement-spec` e `/code-review` neste repositório. O Project `fabrica-de-software` muda o Status sozinho só quando uma PR é ligada, quando uma PR é mergeada e quando o item é fechado. Por isso o ciclo abaixo é explícito.

### Formato

- Um ticket tem as seções `## O que construir` e `## Critérios de aceite`. Quando há pai, também `## Pai`. Os critérios são sempre checklist: `- [ ] …`.
- Critério que só se prova num ambiente real (Maestri, OMP, imagem, GitHub) leva o prefixo `[homologação]`. Critério que depende de julgamento do operador leva `[manual]`.
- Corpos são publicados a partir de arquivo UTF-8 com quebras de linha LF (`--body-file`) e lidos de volta depois de publicados: acentos, checklist e quebras de linha conferidos.

### Quem escreve

Só a sessão que coordena o trabalho escreve no tracker: Status, comentários, checklists e fechamento. Subagentes implementadores relatam o resultado e não escrevem no tracker.

### Status

1. **Início:** `gh issue edit <n> --add-assignee @me` e Status `In progress`.
2. **Integração:** quando o trabalho entra na branch de integração, Status `In review`. Na mesma hora sai um comentário com o SHA, o veredito de cada critério e a evidência de cada um.
3. **Conclusão:** com todos os critérios sem prefixo e os `[homologação]` provados, `gh issue close <n> --reason completed`, com comentário: "integrado em `<branch>` @`<sha>`; chega à main pela PR #N". O workflow do Project leva o item para `Done`, e o fechamento libera os tickets que ele bloqueava. Se a PR for abandonada, os tickets são reabertos.
4. **Workflow "Pull request linked to issue":** quando uma PR é criada ou editada com as linhas `Closes #N`, esse workflow do Project leva todas as issues ligadas para `In progress`, inclusive as fechadas e a da spec. Se acontecer, reaplique o Status real de cada uma.

### Evidência dos critérios

- Cada critério tem um teste com o identificador no nome (`AC-n: …`). O teste é escrito antes da implementação, falha antes e passa depois (`/tdd`).
- O implementador relata, por critério, `passed`, `failed` ou `not_verified`, com a evidência.
- Antes de marcar um critério, a sessão que coordena roda de novo os testes do ticket na branch de integração. Um critério só é marcado `- [x]` com esse resultado.
- No `/code-review`, o eixo Spec confere se cada teste prova o critério. Um achado desmarca o critério afetado e reabre o ticket até a correção.
- Critérios `[homologação]` são provados na Fábrica de homologação (contêiner `fabrica-homolog`, terminal-âncora `Homolog`), com captura ou saída como evidência. Critérios `[manual]` vão para a checklist "Validação manual" da PR.

### Branch de integração e PR

- Os tickets de uma spec convergem numa branch de integração `feat/<slug>`. A PR só é aberta no fim, depois de todos os tickets integrados e do `/code-review`, e não como rascunho no primeiro merge, como sugere o `/implement-spec`. Assim o workflow "Pull request linked to issue" não move as issues durante o trabalho.
- A issue da spec não muda de Status durante a implementação: fica onde estava até o merge da PR fechá-la.
- O corpo da PR segue a skill `pr` e o `AGENTS.md` do operador: tabela `Ticket | Entrega`, lista de correções vindas da revisão, checklist "Validação manual" e uma linha `Closes #N` por issue.
