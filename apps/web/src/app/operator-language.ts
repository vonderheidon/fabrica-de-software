export type StateLabel = { label: string; known: boolean };

const stateLabels: Readonly<Record<string, string>> = {
  accepted: 'Aceita', running: 'Em andamento', succeeded: 'Concluída', failed: 'Falhou', failed_known: 'Falha confirmada', unknown: 'Sem confirmação',
  uncertain: 'Incerta', unavailable: 'Indisponível', pending: 'Pendente', ready: 'Pronta', blocked: 'Impedida',
  passed: 'Aprovada', approved: 'Aprovado', rejected: 'Reprovada', delivered: 'Entregue', not_applicable: 'Não se aplica', not_requested: 'Não solicitado',
  observed: 'Observada', captured: 'Capturada', complete: 'Completa', partial: 'Parcial', active: 'Ativa', inactive: 'Inativa',
  draft: 'Rascunho', preparing: 'Preparando ambiente', implementation: 'Implementação', implementing: 'Implementação', implementer: 'Implementador', reviewer: 'Revisor',
  in_progress: 'Em andamento', in_review: 'Em revisão', verifying: 'Verificação', reviewing: 'Revisão', correcting: 'Correção',
  publishing: 'Publicação', finished: 'Encerrada', interrupted: 'Interrompida', open: 'Aberta', closed: 'Fechada',
  tracked: 'Acompanhada', lost: 'Acompanhamento perdido', stopped: 'Parada confirmada', requested: 'Parada solicitada',
  confirmed: 'Confirmada', removed: 'Removida', not_started: 'Ainda não iniciada', queued: 'Na fila',
  cleanup_uncertain: 'Limpeza sem confirmação', not_configured: 'Não configurado', configured: 'Configurado',
  idle: 'Aguardando ação', saving: 'Salvando', submitting: 'Enviando', expired: 'Expirada', cancelled: 'Cancelada',
  canceled: 'Cancelada', enabled: 'Habilitada', disabled: 'Desabilitada', completed: 'Concluída',
  skipped: 'Dispensada',
};

const codeLabels: Readonly<Record<string, string>> = {
  DISPATCH_FAILED: 'Inicialização da passagem interrompida',
  PROJECT_STORAGE_ROOT_UNAVAILABLE: 'Área gerenciada do projeto indisponível',
  IMPLEMENTATION_BLOCKED: 'Implementação impedida por pré-requisito',
  ISSUE_CLOSED: 'Issue fechada', NOT_AN_ISSUE: 'O item não é uma issue executável',
  READ_INCOMPLETE: 'Leitura incompleta', REPOSITORY_MISMATCH: 'Repositório diferente do projeto',
  PROJECT_MEMBERSHIP_MISSING: 'Vínculo da issue ao quadro não confirmado', STATUS_MISMATCH: 'Status diferente do esperado', OPEN_BLOCKERS: 'Dependências abertas',
  ISSUE_TITLE_REQUIRED: 'Informe o título da issue', ISSUE_OBJECTIVE_REQUIRED: 'Informe o objetivo da issue',
  CRITERIA_LIST_INVALID: 'Revise a lista de critérios de aceite', CRITERION_ID_INVALID: 'Corrija a identificação dos critérios',
  CRITERION_ID_DUPLICATED: 'Use identificadores distintos para os critérios', CRITERION_TEXT_INVALID: 'Revise o texto dos critérios',
  SCAFFOLD_GIT_IDENTITY_REQUIRED: 'Vincule sua conta GitHub antes de criar o projeto',
  COMMIT_IDENTITY_UNAVAILABLE: 'Identidade da conta GitHub vinculada não confirmada',
  GIT_VERSION_UNSUPPORTED: 'Git incompatível com a proteção contra fetch implícito',
  SCAFFOLD_GIT_CONFIG_FAILED: 'Falha ao consultar a configuração do Git',
  GIT_UNAVAILABLE: 'Executável Git indisponível',
  CREATION_REMOTE_DESCRIPTION_UNCONFIRMED: 'Descrição do repositório sem confirmação; consulte novamente a criação',
  CREATION_REMOTE_DESCRIPTION_CHANGED: 'Descrição alterada no GitHub; preserve o texto e confira a criação',
  CREATION_CLOCK_SKEW: 'Relógio do computador diferente do GitHub; acerte o relógio e tente de novo',
  ACCOUNT_UNOBSERVED: 'Conta GitHub sem vínculo', ACCOUNT_REQUIRED: 'Conta GitHub necessária', ACCOUNT_NOT_CONFIGURED: 'Conta GitHub sem vínculo',
  ACCOUNT_MISMATCH: 'Conta ativa diferente da conta vinculada', GITHUB_IDENTITY_CONFIRMED: 'Conta GitHub confirmada',
  GITHUB_IDENTITY_UNAVAILABLE: 'Identidade da conta GitHub não confirmada', RATE_LIMITED: 'Limite temporário do GitHub',
  PROJECTS_ROOT_REQUIRED: 'Pasta dos projetos necessária', PROJECTS_ROOT_UNAVAILABLE: 'Pasta dos projetos indisponível',
  PROJECTS_ROOT_CHANGED: 'A pasta dos projetos mudou', PROJECTS_ROOT_NOT_CONFIRMED: 'Pasta dos projetos não confirmada',
  PROJECT_FOLDER_UNAVAILABLE: 'Pasta do projeto indisponível', PROJECTS_FOLDER_NOT_MOUNTED: 'Pasta dos projetos não montada',
  PROJECTS_FOLDER_NOT_WRITABLE: 'Pasta dos projetos sem permissão de escrita', PROJECT_FOLDER_INVALID: 'Pasta fora da lista de /projetos',
  CONFIGURATION_RECORDED: 'Configuração consultada', EXECUTION_REVALIDATION_REQUIRED: 'Nova validação necessária antes de iniciar',
  IMPLEMENTER_PROFILE_REQUIRED: 'Perfil de Implementador necessário', REVIEWER_PROFILE_REQUIRED: 'Perfil de Revisor necessário', GUIDE_PROFILE_REQUIRED: 'Perfil de Guia necessário',
  PROFILE_REQUIRED: 'Perfil de execução necessário', PROFILE_TYPE_CHANGE_BLOCKED: 'Perfil ainda usado por projetos',
  PROFILE_DELETE_BLOCKED: 'Perfil ainda usado por projetos', PROFILE_ACTIVE_ATTEMPT_BLOCKED: 'Tentativa ativa usa este perfil',
  ACCOUNT_SWITCH_ATTEMPT_ACTIVE: 'Tentativa ativa impede a troca de conta', KANBAN_DIVERGENCE: 'Status do quadro divergente',
  ASSIGNEE_MISMATCH: 'Responsável da issue divergente', DELIVERY_INTEGRITY_FAILED: 'Integridade da versão não confirmada',
  CAPTURE_CONTINUITY_REVOKED: 'Continuidade da captura revogada', CAPTURE_REF_CONFLICT: 'Referência da captura divergente',
  HUMAN_DECISION: 'Aguardando decisão do operador', QUESTION_EXPIRED: 'Pergunta expirada',
  CAPTURE_FAILED: 'Captura da versão falhou',
  PREVIOUS_ATTEMPT_NOT_STOPPED: 'Parada física da tentativa anterior não confirmada',
  PREVIOUS_ATTEMPT_REQUIRED: 'Selecione a tentativa anterior para reutilizar o workspace',
  PREVIOUS_ATTEMPT_NOT_LATEST: 'A issue teve uma tentativa mais recente', WORKSPACE_RESOLUTION_CONFLICT: 'Localização do workspace da issue ambígua',
  WORKSPACE_SHARED: 'Ambiente compartilhado com outra tentativa', WORKSPACE_MISSING: 'Ambiente herdado ausente',
  RESOURCE_NOT_STOPPED: 'Parada dos terminais da tentativa ainda não confirmada', REMOVAL_IN_PROGRESS: 'Remoção do ambiente já em andamento',
  RETAINED_CONTENT_AT_RISK: 'A pasta de trabalho tem conteúdo que não está na versão guardada', RESOURCE_MISSING: 'Pasta de trabalho não encontrada',
  REMOVAL_FAILED: 'A remoção da pasta de trabalho falhou', EBUSY: 'Arquivo em uso por outro programa', EPERM: 'Permissão negada pelo sistema de arquivos',
  WORKSPACE_ROOT_UNAVAILABLE: 'Raiz gerenciada do workspace indisponível', WORKSPACE_PATH_UNAVAILABLE: 'Caminho do workspace indisponível',
  WORKSPACE_IDENTITY_MISMATCH: 'Identidade do ambiente herdado divergente', WORKSPACE_REPOSITORY_MISMATCH: 'Repositório do ambiente herdado divergente',
  WORKSPACE_SNAPSHOT_FAILED: 'Snapshot do ambiente herdado falhou', WORKSPACE_SNAPSHOT_IMPORT_FAILED: 'Snapshot do ambiente não pôde ser vinculado ao checkout',
  WORKSPACE_ATTEMPT_BRANCH_EXISTS: 'Branch da tentativa já existe', WORKSPACE_CONTENT_INVALID: 'Conteúdo do ambiente herdado não pôde ser validado',
  EXECUTOR_COST_NOT_OBSERVED: 'Custo não fornecido pelo executor', NATIVE_OPEN_UNAVAILABLE: 'Abertura nativa indisponível',
  DECLARED_NEW_FILE_IGNORED: 'Arquivo novo ignorado', KNOWN_SECRET_EXCLUDED: 'Arquivo excluído pela regra de segurança',
  RESULT_INVALID: 'Resultado precisa de correção', RESULT_CONFLICT: 'Resultado conflita com um resultado anterior',
  MAESTRI_CONTEXT_CONFIRMED: 'Contexto Maestri/OMP disponível', CONTEXT_UNAVAILABLE: 'Contexto local indisponível',
  TRACKING_LOST: 'Acompanhamento da tentativa perdido', RESOURCE_STATE_UNCERTAIN: 'Estado dos recursos sem confirmação',
  RESOURCE_OWNERSHIP_UNCONFIRMED: 'Vínculo dos recursos sem confirmação', RESOURCES_NOT_OBSERVED: 'Recursos ainda não observados',
  RESOURCES_RECORDED: 'Recursos registrados', CREATION_EFFECT_UNKNOWN: 'Efeito da criação sem confirmação',
  COMMENT_NOT_OBSERVED: 'Comentário de entrega não encontrado na issue', STATUS_SUPERSEDED: 'Quadro em outro Status; escrita anterior encerrada',
  CREATION_RESOURCES_RECORDED: 'Recursos da criação registrados', DIAGNOSTIC_CHECK_UNAVAILABLE: 'Verificação indisponível',
  VALIDATION_FAILED: 'Dados precisam de revisão', PAYLOAD_TOO_LARGE: 'Conteúdo acima do limite permitido',
  SESSION_REQUIRED: 'Sessão técnica necessária', CSRF_INVALID: 'Sessão técnica desatualizada',
  STORAGE_UNAVAILABLE: 'Persistência local indisponível', REQUEST_TIMEOUT: 'A solicitação excedeu o prazo',
  INTERNAL_ERROR: 'Falha interna', NOT_FOUND: 'Item não encontrado',
};

type OperatorCopy = { title: string; cause: string; nextAction: string };
const projectImportCopy: Readonly<Record<string, OperatorCopy>> = {
  IMPORT_URL_INVALID: { title: 'URL do repositório inválida', cause: 'A URL informada não é de um repositório GitHub ou contém credenciais.', nextAction: 'Informe a URL HTTPS ou SSH do repositório, sem credenciais embutidas.' },
  IMPORT_FOLDER_INVALID: { title: 'Nome da pasta inválido', cause: 'O nome da pasta deve ser um único nome simples, sem separadores, sem caracteres reservados do Windows e sem ponto ou espaço no final.', nextAction: 'Escolha outro nome para a Pasta do projeto.' },
  IMPORT_DESTINATION_RESERVED: { title: 'Pasta já reservada', cause: 'Outro cadastro ou criação em andamento, ou um projeto já cadastrado, usa esta pasta.', nextAction: 'Escolha outro nome de pasta ou aguarde a conclusão da operação em andamento.' },
  IMPORT_DESTINATION_OCCUPIED: { title: 'Pasta ocupada', cause: 'A pasta escolhida já tem outro conteúdo. Escolha outro nome.', nextAction: 'Use uma pasta vazia ou um clone deste mesmo repositório.' },
  IMPORT_BASE_BRANCH_NOT_FOUND: { title: 'Branch base não encontrada', cause: 'A branch base escolhida não existe no repositório GitHub.', nextAction: 'Escolha uma branch existente ou deixe vazio para usar a branch padrão do repositório.' },
  IMPORT_REPOSITORY_UNAVAILABLE: { title: 'Repositório indisponível', cause: 'O repositório não pôde ser lido no GitHub com a conta vinculada.', nextAction: 'Confira a URL, o acesso da conta vinculada e tente novamente.' },
  IMPORT_URL_REWRITE_UNSUPPORTED: { title: 'Configuração do Git não suportada', cause: 'A configuração do Git neste computador reescreve URLs (insteadOf), o que impede um clone confiável.', nextAction: 'Remova a reescrita de URL da configuração do Git e tente novamente.' },
  IMPORT_CLONE_FAILED: { title: 'Clone não concluído', cause: 'O Git não conseguiu clonar o repositório para a Pasta do projeto.', nextAction: 'Confira a conexão e as credenciais do Git e tente novamente.' },
  IMPORT_VERIFICATION_FAILED: { title: 'Pasta não confirmada', cause: 'A pasta clonada não corresponde ao repositório ou à branch base esperados.', nextAction: 'Confira a pasta e tente novamente com outro nome.' },
  IMPORT_CLEANUP_FAILED: { title: 'Pasta criada não removida', cause: 'O cadastro falhou e a pasta criada por esta operação não pôde ser removida.', nextAction: 'Confira e remova a pasta manualmente antes de tentar novamente.' },
  IMPORT_INTERRUPTED: { title: 'Cadastro interrompido', cause: 'O controlador foi encerrado antes de concluir o cadastro.', nextAction: 'Tente novamente; o cadastro recomeça a partir do estado confirmado.' },
  PROJECT_FOLDER_NOT_CLONE: { title: 'Pasta não é clone do repositório', cause: 'A pasta escolhida não é um clone do repositório deste projeto.', nextAction: 'Escolha um checkout Git da lista de /projetos.' },
  PROJECT_FOLDER_MISSING: { title: 'Pasta do projeto ausente', cause: 'Este projeto não tem uma Pasta do projeto local confirmada.', nextAction: 'Clone o repositório dentro de ./projetos e cadastre o projeto pela lista.' },
  PROJECT_FOLDER_UNAVAILABLE: { title: 'Pasta do projeto indisponível', cause: 'A pasta do projeto não existe mais dentro de /projetos.', nextAction: 'Restaure a pasta em ./projetos e consulte o projeto novamente.' },
  PROJECTS_FOLDER_NOT_MOUNTED: { title: 'Pasta dos projetos não montada', cause: '/projetos não está montada a partir de ./projetos.', nextAction: 'Suba a fábrica pelo compose com ./projetos montada em /projetos e verifique de novo.' },
  PROJECTS_FOLDER_NOT_WRITABLE: { title: 'Pasta dos projetos sem permissão de escrita', cause: 'O contêiner não consegue gravar em /projetos.', nextAction: 'Ajuste as permissões de ./projetos no computador e verifique de novo.' },
  PROJECT_FOLDER_INVALID: { title: 'Pasta fora da lista de /projetos', cause: 'A pasta escolhida não é um checkout Git direto de /projetos.', nextAction: 'Escolha um item da lista de /projetos.' },
  SOURCE_KIND_UNSUPPORTED: { title: 'Cadastro por URL indisponível aqui', cause: 'A origem GitHub não é gravada diretamente; o cadastro por URL clona o repositório para a Pasta do projeto.', nextAction: 'Use Adicionar existente → Repositório GitHub ou escolha um checkout da lista de /projetos.' },
  LOCAL_COMMIT_PENDING_PUSH: { title: 'Commit local pendente de push', cause: 'O setup gravou os arquivos de engenharia na branch base local sem enviar para o GitHub.', nextAction: 'Execute git push na pasta do projeto quando quiser publicar esse commit.' },
  SETUP_TEMPLATES_UNAVAILABLE: { title: 'Modelos de setup indisponíveis', cause: 'Os arquivos de modelo do plugin mattpocock-skills não foram encontrados.', nextAction: 'Reinicie a Fábrica com `fabrica` para reinstalar o plugin.' },
  IMPORT_SETUP_FAILED: { title: 'Falha no setup inicial', cause: 'Não foi possível concluir o setup inicial após o registro do projeto.', nextAction: 'Consulte o estado do projeto e tente reconciliar os itens pendentes.' },
  IMPORT_SETUP_WORKTREE_DIRTY: { title: 'Setup inicial parado por alterações não commitadas', cause: 'A Pasta do projeto tem alterações não commitadas em arquivos que o setup grava (CLAUDE.md, AGENTS.md, docs/agents ou o workflow de formato).', nextAction: 'Faça commit ou descarte essas alterações na Pasta do projeto e configure o fluxo de novo.' },
  IMPORT_LABELS_NOT_AUTHORIZED: { title: 'Criação de rótulos não autorizada', cause: 'O controlador não recebeu autorização para criar rótulos neste repositório.', nextAction: 'Confira a autorização do repositório e tente novamente.' },
  IMPORT_LABELS_UNCONFIRMED: { title: 'Rótulos não confirmados', cause: 'Não foi possível confirmar a criação dos rótulos obrigatórios no GitHub.', nextAction: 'Verifique a conexão e tente novamente.' },
  IMPORT_BOARD_UNAVAILABLE: { title: 'GitHub Projects indisponíveis', cause: 'Não foi possível consultar os GitHub Projects ligados ao repositório.', nextAction: 'Confira as permissões da conta conectada e tente novamente.' },
  IMPORT_BOARD_UNRESOLVED: { title: 'GitHub Project sem confirmação', cause: 'A associação ou criação do quadro Kanban ainda precisa de confirmação no GitHub.', nextAction: 'Confira o quadro no GitHub e retome a operação.' },
  IMPORT_BOARD_FAILED: { title: 'Falha ao configurar GitHub Project', cause: 'O GitHub recusou configurar o campo Status ou a visão Kanban no Project selecionado.', nextAction: 'Confira as permissões e estrutura do Project e tente novamente.' },
  IMPORT_REMOTE_CONTEXT_UNCONFIRMED: { title: 'Contexto GitHub não confirmado', cause: 'A conta conectada ou o repositório não pôde ser confirmado durante o setup.', nextAction: 'Confira a conta vinculada em Configuração e tente novamente.' },
};

const diagnosticCopy: Readonly<Record<string, OperatorCopy>> = {
  ...projectImportCopy,
  DISPATCH_FAILED: { title: 'Inicialização da passagem interrompida', cause: 'O controlador não conseguiu concluir a preparação do ambiente ou iniciar a passagem.', nextAction: 'Consulte os registros da tentativa para identificar a falha antes de executar a issue de novo.' },
  PROJECT_STORAGE_ROOT_UNAVAILABLE: { title: 'Área gerenciada do projeto indisponível', cause: 'O controlador não conseguiu confirmar a localização gerenciada necessária à tentativa.', nextAction: 'Confira a localização e os registros do projeto antes de continuar. Preserve as pastas existentes.' },
  IMPLEMENTATION_BLOCKED: { title: 'Implementação impedida', cause: 'O Implementador registrou um pré-requisito bloqueante. A tentativa não avançou para revisão.', nextAction: 'Consulte o resultado do Implementador, resolva o pré-requisito e execute a issue de novo, ou encerre a atual.' },
  ACCOUNT_CHANGED: { title: 'Conta ativa diferente da vinculada', cause: 'A conta GitHub observada mudou em relação à conta vinculada.', nextAction: 'Confira a conta ativa e o vínculo em Configuração; depois, tente de novo.' },
  ISSUE_CLOSED: { title: 'Issue fechada', cause: 'A issue selecionada está fechada no GitHub.', nextAction: 'Selecione uma issue aberta ou revise seu estado no GitHub e consulte novamente.' },
  NOT_AN_ISSUE: { title: 'Item não executável', cause: 'O item selecionado não é uma issue executável; pode ser um rascunho ou pull request.', nextAction: 'Selecione uma issue vinculada ao quadro configurado.' },
  READ_INCOMPLETE: { title: 'Leitura incompleta', cause: 'A consulta não confirmou todos os dados necessários da issue e do quadro.', nextAction: 'Consulte as issues novamente antes de iniciar.' },
  REPOSITORY_MISMATCH: { title: 'Repositório diferente', cause: 'A issue pertence a um repositório diferente do configurado no projeto.', nextAction: 'Confira a origem do projeto e selecione uma issue do repositório correspondente.' },
  ISSUE_CONTEXT_INVALID: { title: 'Issue não confirmada', cause: 'A identidade ou o repositório da issue selecionada não foi confirmado.', nextAction: 'Confira o projeto e consulte a issue novamente.' },
  PROJECT_MEMBERSHIP_MISSING: { title: 'Vínculo ao quadro não confirmado', cause: 'A issue não tem um vínculo ativo confirmado com o quadro configurado.', nextAction: 'Confira o quadro, o arquivamento do item e o vínculo da issue no GitHub. Depois, consulte novamente.' },
  STATUS_MISMATCH: { title: 'Status diferente do esperado', cause: 'O Status da issue não corresponde ao esperado para este início.', nextAction: 'Confira o Status no GitHub e o mapeamento do projeto. A nova tentativa preserva a exceção existente de início fora de Ready.' },
  OPEN_BLOCKERS: { title: 'Dependências abertas', cause: 'A issue tem bloqueadores ainda abertos no GitHub.', nextAction: 'Resolva os bloqueadores e consulte a issue novamente.' },
  REMOTE_MISMATCH: { title: 'Base local e remota divergentes', cause: 'As referências local e remota observadas não apontam para a mesma base.', nextAction: 'Confira a origem e a branch-base; consulte novamente sem substituir a base silenciosamente.' },
  REPOSITORY_ARCHIVED: { title: 'Repositório arquivado', cause: 'O repositório GitHub da issue está arquivado.', nextAction: 'Revise o arquivamento no GitHub antes de executar a issue de novo.' },
  PROJECT_CONFIGURATION_CHANGED: { title: 'Configuração do projeto alterada', cause: 'A tentativa está vinculada a outra revisão da configuração do projeto.', nextAction: 'Confira a configuração efetiva e execute a issue de novo.' },
  PROFILE_REFERENCE_CHANGED: { title: 'Referência de perfil alterada', cause: 'O perfil escolhido foi alterado ou não está mais disponível na revisão selecionada.', nextAction: 'Confira o perfil efetivo e selecione uma referência atual, sem substituir a escolha automaticamente.' },
  PROFILE_TYPE_MISMATCH: { title: 'Perfil de outro papel', cause: 'O tipo do perfil escolhido não corresponde ao papel escolhido nos Ajustes da issue.', nextAction: 'Selecione um perfil ativo do papel correspondente.' },
  PROJECT_PROFILE_TYPE_MISMATCH: { title: 'Associação de perfil incompatível', cause: 'Um perfil associado ao projeto não corresponde ao papel esperado.', nextAction: 'Corrija a associação na configuração deste projeto.' },
  PROJECT_OWNER_MISMATCH: { title: 'Proprietário do quadro divergente', cause: 'O proprietário observado não corresponde ao quadro configurado.', nextAction: 'Confira o quadro e seu proprietário na configuração deste projeto.' },
  STATUS_MAPPING_INVALID: { title: 'Mapeamento de Status inválido', cause: 'O campo ou uma das opções de Status configuradas não foi confirmado no quadro.', nextAction: 'Atualize as opções e confira os cinco valores de Status na configuração deste projeto.' },
  SCAFFOLD_GIT_IDENTITY_REQUIRED: { title: 'Autoria do commit inicial ausente', cause: 'Nenhuma conta GitHub está vinculada e o Git não tem nome e e-mail configurados para o commit inicial.', nextAction: 'Vincule sua conta GitHub em Configuração e crie novamente o projeto. Nenhum arquivo foi criado.' },
  COMMIT_IDENTITY_UNAVAILABLE: { title: 'Autoria do commit não confirmada', cause: 'A conta ativa no GitHub CLI não pôde ser confirmada como a conta vinculada, então a autoria do commit não foi determinada.', nextAction: 'Verifique o status do GitHub em Configuração e tente novamente. Nenhum arquivo foi criado.' },
  GIT_VERSION_UNSUPPORTED: { title: 'Atualize ou selecione um Git compatível', cause: 'O executável Git não confirmou suporte a --no-lazy-fetch. Git 2.43 não oferece essa proteção contra busca implícita de objetos.', nextAction: 'Instale ou selecione Git 2.45.0 ou superior e execute nova detecção em Configuração. Não desative a proteção; esta falha não indica ausência de nome e e-mail.' },
  SCAFFOLD_GIT_CONFIG_FAILED: { title: 'Não foi possível ler a configuração do Git', cause: 'O comando de consulta da configuração falhou; a autoria do commit inicial não foi determinada.', nextAction: 'Confira o executável e a configuração do Git. Selecione Git 2.45.0 ou superior com suporte a --no-lazy-fetch e execute nova detecção antes de tentar novamente. Não reconfigure nome e e-mail apenas por esta falha.' },
  GIT_UNAVAILABLE: { title: 'Git indisponível para a operação', cause: 'O executável Git não pôde ser iniciado ou a consulta excedeu os limites; isso não comprova ausência de autoria.', nextAction: 'Confira o caminho e o acesso ao executável Git em Configuração e execute nova detecção antes de tentar novamente.' },
  GIT_ENCODING_UNSUPPORTED: { title: 'Resposta do Git não pôde ser lida', cause: 'O Git retornou texto com codificação incompatível; a autoria não pôde ser determinada.', nextAction: 'Confira a configuração e a codificação do Git antes de tentar novamente.' },
  GIT_INPUT_FAILED: { title: 'Comunicação com o Git interrompida', cause: 'O processo Git não recebeu a entrada da operação; a autoria não pôde ser determinada.', nextAction: 'Confira a disponibilidade do Git e execute nova detecção antes de tentar novamente.' },
  CREATION_REMOTE_DESCRIPTION_UNCONFIRMED: { title: 'Descrição sem confirmação', cause: 'O repositório foi criado, mas a atualização da descrição não foi confirmada.', nextAction: 'Consulte os efeitos preservados para conferir a descrição, sem recriar o repositório.' },
  CREATION_REMOTE_DESCRIPTION_CHANGED: { title: 'Descrição alterada no GitHub', cause: 'A descrição foi editada após a criação e foi preservada.', nextAction: 'Confira a descrição no GitHub antes de prosseguir com a criação.' },
  CREATION_CLOCK_SKEW: { title: 'Relógio do computador fora de hora', cause: 'O relógio do computador difere do horário do GitHub em mais de 5 minutos, e a Fábrica não consegue confirmar quando o repositório foi criado.', nextAction: 'Acerte a data, a hora e o fuso do computador (sincronização automática ligada) e tente a criação de novo.' },
  ORIGIN_INVALID: { title: 'Origem não confirmada', cause: 'Não foi possível confirmar o repositório GitHub da Pasta do projeto.', nextAction: 'Confira a Pasta do projeto na configuração do projeto e consulte novamente.' },
  BASE_BRANCH_INVALID: { title: 'Branch-base não confirmada', cause: 'A consulta da origem não confirmou a branch-base escolhida.', nextAction: 'Confirme a origem e selecione uma branch existente no projeto.' },
  BASE_UNCONFIRMED: { title: 'Base remota não confirmada', cause: 'O commit da branch-base no GitHub ainda não foi confirmado.', nextAction: 'Confira o remoto e a branch-base antes de executar de novo.' },
  EXECUTOR_REVALIDATION_REQUIRED: { title: 'Executor será conferido no início', cause: 'Esta conferência ainda não inicia agentes. O contexto Maestri/OMP será validado ao executar.', nextAction: 'Resolva os demais impedimentos e execute a issue. O início continuará condicionado à validação do executor.' },
  PROJECT_REQUIRED: {
    title: 'Selecione o quadro do projeto',
    cause: 'O quadro GitHub e o mapeamento de Status ainda não foram configurados.',
    nextAction: 'Abra a configuração do projeto, confirme o repositório, vincule o quadro e mapeie as cinco opções de Status V3.',
  },
  REMOTE_UNCONFIRMED: {
    title: 'Confirme o repositório GitHub',
    cause: 'O projeto ainda não tem um repositório GitHub confirmado.',
    nextAction: 'Abra a configuração do projeto e confirme a origem GitHub antes de executar uma issue.',
  },
  CODE_NOT_PUBLISHED: {
    title: 'Publique a branch-base',
    cause: 'O commit da branch-base ainda não está confirmado no repositório GitHub.',
    nextAction: 'Publique a branch-base configurada e execute a issue de novo.',
  },
  PROFILES_REQUIRED: {
    title: 'Selecione os perfis do projeto',
    cause: 'Falta associar um perfil de Implementador e um de Revisor ao projeto.',
    nextAction: 'Abra a configuração do projeto e selecione um perfil ativo para cada papel. Se necessário, crie-os em Perfis.',
  },
  LOCAL_CHANGES_EXCLUDED: {
    title: 'Alterações locais ficam preservadas',
    cause: 'A tentativa usa somente o histórico commitado da origem.',
    nextAction: 'Confira se as alterações necessárias já estão commitadas antes de executar uma issue.',
  },
  PROJECT_NOT_READY: {
    title: 'Configure o projeto para a fila',
    cause: 'Um projeto ainda precisa do quadro GitHub ou do repositório confirmado.',
    nextAction: 'Abra Projetos, selecione o projeto indicado e configure a origem e o quadro pelo nome.',
  },
  PROJECT_QUEUE_BLOCKED: {
    title: 'Fila bloqueada neste projeto',
    cause: 'A consulta deste projeto não foi confirmada. Os demais projetos disponíveis podem continuar.',
    nextAction: 'Abra a configuração do projeto indicado e confira o quadro, o acesso e os perfis. A consulta será repetida automaticamente.',
  },
  GLOBAL_AUTOMATION_PAUSED: {
    title: 'Fila global pausada',
    cause: 'A automação pode estar habilitada no projeto, mas a fila global está pausada.',
    nextAction: 'Abra Configuração, marque Automação global habilitada em Automação e acompanhamento e salve a configuração.',
  },
  ACCOUNT_UNOBSERVED: {
    title: 'Vincule uma conta GitHub',
    cause: 'Nenhuma conta GitHub foi vinculada a esta instalação.',
    nextAction: 'Abra Configuração, verifique o status do GitHub e vincule uma conta ativa.',
  },
  ACCOUNT_REQUIRED: {
    title: 'Vincule uma conta GitHub',
    cause: 'A configuração ainda não tem uma conta vinculada.',
    nextAction: 'Abra Configuração, verifique o status do GitHub e vincule uma conta ativa.',
  },
  ACCOUNT_NOT_CONFIGURED: {
    title: 'Vincule uma conta GitHub',
    cause: 'A configuração ainda não tem uma conta vinculada.',
    nextAction: 'Abra Configuração, verifique o status do GitHub e vincule uma conta ativa.',
  },
  ACCOUNT_MISMATCH: {
    title: 'Confira a conta GitHub ativa',
    cause: 'A identidade ativa observada difere da conta vinculada à fábrica.',
    nextAction: 'Confirme a conta ativa no GitHub CLI e use a ação explícita de troca em Configuração.',
  },
  RATE_LIMITED: {
    title: 'Aguarde a próxima consulta ao GitHub',
    cause: 'O GitHub pediu uma pausa antes de aceitar novas consultas de identidade.',
    nextAction: 'Aguarde o horário previsto para a próxima consulta antes de verificar o status novamente.',
  },
  GITHUB_IDENTITY_UNAVAILABLE: {
    title: 'Identidade GitHub não confirmada',
    cause: 'A consulta não confirmou que a identidade ativa do GitHub CLI corresponde a uma conta válida.',
    nextAction: 'Consulte o diagnóstico principal da conexão e aguarde o horário indicado antes de tentar novamente.',
  },
  ACCOUNT_SWITCH_ATTEMPT_ACTIVE: {
    title: 'Aguarde a tentativa ativa',
    cause: 'A conta atual ainda tem uma tentativa sem resultado final.',
    nextAction: 'Consulte a tentativa e aguarde o encerramento antes de trocar a conta vinculada.',
  },
  KANBAN_DIVERGENCE: {
    title: 'Revise o Status do quadro',
    cause: 'O Status observado no GitHub não corresponde ao mapeamento configurado para este projeto.',
    nextAction: 'Confira o campo e as opções em Configuração e corrija o Status no GitHub quando necessário.',
  },
  ASSIGNEE_MISMATCH: {
    title: 'Confira o responsável da issue',
    cause: 'O responsável observado não corresponde à conta vinculada à esteira.',
    nextAction: 'Revise a atribuição no GitHub e revalide a autoridade antes de continuar.',
  },
  DELIVERY_INTEGRITY_FAILED: {
    title: 'Versão não íntegra',
    cause: 'A integridade da versão selecionada não foi confirmada.',
    nextAction: 'Consulte os detalhes da versão e não autorize publicação até que a integridade seja confirmada.',
  },
  PROJECTS_ROOT_REQUIRED: {
    title: 'Confirme a pasta dos projetos',
    cause: 'A pasta necessária para novos projetos ainda não foi confirmada.',
    nextAction: 'Abra Configuração e confirme a pasta fixa /projetos.',
  },
  PROJECTS_ROOT_UNAVAILABLE: {
    title: 'Revise a pasta dos projetos',
    cause: 'A pasta salva não está acessível para leitura e gravação neste momento.',
    nextAction: 'Confira se ./projetos está montada e gravável e confirme /projetos novamente em Configuração.',
  },
  PROJECTS_ROOT_CHANGED: {
    title: 'Confirme novamente a pasta',
    cause: 'A pasta observada difere daquela que foi confirmada anteriormente.',
    nextAction: 'Abra Configuração e confirme /projetos novamente antes de continuar.',
  },
  PROJECTS_ROOT_NOT_CONFIRMED: {
    title: 'Confirme a pasta dos projetos',
    cause: 'A pasta informada ainda não tem uma confirmação válida.',
    nextAction: 'Abra Configuração e confirme a pasta fixa /projetos.',
  },
  IMPLEMENTER_PROFILE_REQUIRED: {
    title: 'Configure um perfil de Implementador',
    cause: 'Não há um perfil vivo de Implementador disponível para esta configuração.',
    nextAction: 'Abra Perfis, crie ou ajuste um perfil de Implementador e selecione-o no projeto.',
  },
  REVIEWER_PROFILE_REQUIRED: {
    title: 'Configure um perfil de Revisor',
    cause: 'Não há um perfil vivo de Revisor disponível para esta configuração.',
    nextAction: 'Abra Perfis, crie ou ajuste um perfil de Revisor e selecione-o no projeto.',
  },
  PROFILE_REQUIRED: {
    title: 'Configure os perfis do projeto',
    cause: 'A configuração precisa de um perfil para cada papel do ciclo.',
    nextAction: 'Abra Perfis e selecione um Implementador e um Revisor para o projeto.',
  },
  EXECUTION_REVALIDATION_REQUIRED: {
    title: 'Valide os pré-requisitos antes de iniciar',
    cause: 'As escolhas salvas precisam ser conferidas com o contexto atual antes de iniciar.',
    nextAction: 'Revise os pré-requisitos do projeto e execute a issue de novo.',
  },
  CONFIGURATION_RECORDED: {
    title: 'Configuração consultada',
    cause: 'Os dados salvos e os vínculos locais foram consultados.',
    nextAction: 'Revalide a conta e o executor ao executar a próxima tentativa.',
  },
  MAESTRI_CONTEXT_CONFIRMED: {
    title: 'Contexto local disponível',
    cause: 'O terminal âncora confirmou o contexto Maestri/OMP nesta consulta.',
    nextAction: 'A confirmação vale para este instante; a execução ainda exige validação no início.',
  },
  TRACKING_LOST: {
    title: 'Acompanhamento interrompido',
    cause: 'O controlador perdeu o acompanhamento necessário para continuar a tentativa.',
    nextAction: 'Consulte os recursos e resultados registrados e avalie a ação de recuperação disponível.',
  },
  RESOURCE_STATE_UNCERTAIN: {
    title: 'Confirme o estado dos recursos',
    cause: 'Um ou mais recursos não têm confirmação atual de inicialização ou parada.',
    nextAction: 'Consulte os recursos da tentativa e a confirmação de parada no host executor.',
  },
  RESOURCE_OWNERSHIP_UNCONFIRMED: {
    title: 'Confirme os recursos registrados',
    cause: 'O vínculo de ownership de um recurso não foi confirmado.',
    nextAction: 'Atualize os recursos da tentativa e consulte o host executor.',
  },
  RESOURCES_NOT_OBSERVED: {
    title: 'Recursos ainda não observados',
    cause: 'Esta consulta não encontrou recursos registrados para o contexto.',
    nextAction: 'Atualize os fatos e consulte novamente após o início da operação correspondente.',
  },
  CREATION_EFFECT_UNKNOWN: {
    title: 'Confirme a criação parcial',
    cause: 'Um efeito da criação ainda não tem resultado confirmado.',
    nextAction: 'Abra o detalhe da criação e reconcilie somente o efeito indicado pelo controlador.',
  },
  DIAGNOSTIC_CHECK_UNAVAILABLE: {
    title: 'A verificação não terminou',
    cause: 'A consulta não terminou com uma observação válida.',
    nextAction: 'Confira o contexto e solicite outra verificação; nenhum efeito será repetido automaticamente.',
  },
};

const errorCopy: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(projectImportCopy).map(([code, copy]) => [code, `${copy.cause} ${copy.nextAction}`])),
  INTEGRATION_LIMIT: 'A base Git do destino mudou e a integração exige outra rodada de validação, mas o limite de correções desta tentativa foi atingido. A versão aprovada foi preservada. Execute a issue de novo para começar uma nova tentativa e adaptar a entrega.',
  INTEGRATION_REVIEW_PENDING: 'A base Git do destino mudou. A integração está em uma nova rodada e precisa de validação e revisão antes da entrega.',
  DELIVERY_BASE_CHANGED: 'A base Git do destino difere da base de publicação prevista. Consulte o estado da integração antes de tentar novamente.',
  PR_BASE_MISMATCH: 'A branch base no GitHub não está no mesmo commit da branch base local de onde a branch nova parte (por exemplo, commits locais ainda sem push). Publique ou atualize a branch base na Pasta do projeto e tente concluir a entrega de novo.',
  EFFECT_UNRESOLVED: 'Uma escrita no GitHub desta tentativa (comentário ou Status do quadro) ainda aguarda confirmação. A ação fica disponível assim que ela for confirmada.',
  ATTEMPT_NOT_FINISHED: 'A tentativa ainda não terminou. Aguarde o encerramento para publicar a versão aprovada.',
  PUBLICATION_BUSY: 'Outra publicação desta tentativa está em andamento. Aguarde a conclusão dela.',
  ICR_ENVIRONMENT_UNAVAILABLE: 'O ambiente com os arquivos da versão aprovada não está disponível para concluir o ICR.',
  DELIVERY_BRANCH_IN_USE: 'A branch de destino também está aberta em outra worktree. Troque a branch dessa worktree e tente concluir a entrega novamente.',
  PROJECT_FOLDER_DIRTY: 'A Pasta do projeto tem alterações não salvas em commit. Faça commit, guarde ou descarte esses arquivos e use "Tentar de novo".',
  PROJECT_FOLDER_UNTRACKED_CONFLICT: 'A Pasta do projeto tem arquivos que a entrega precisa escrever. Mova ou remova esses arquivos e use "Tentar de novo".',
  PROJECT_FOLDER_PATH_HIDDEN: 'Há arquivos da entrega marcados como "assume-unchanged" ou "skip-worktree" na Pasta do projeto. Remova a marca e use "Tentar de novo".',
  PROJECT_FOLDER_BUSY: 'O Git da Pasta do projeto está ocupado com outra operação ou trava. Conclua ou cancele essa operação e use "Tentar de novo"; a fábrica nunca apaga a trava.',
  PROJECT_FOLDER_DETACHED_HEAD: 'A Pasta do projeto está com HEAD solto. Volte para a branch de destino e use "Tentar de novo".',
  PROJECT_FOLDER_BRANCH_CHANGED: 'A Pasta do projeto está em outra branch. Volte para a branch de destino e use "Tentar de novo".',
  PROJECT_FOLDER_CONFIG_CHANGED: 'A configuração de fim de linha ou de arquivos do Git mudou desde a inspeção. Reverta a mudança e use "Tentar de novo".',
  PROJECT_FOLDER_INVALID: 'Pasta do projeto inválida: ela deixou de ser um clone do mesmo repositório. Restaure a pasta cadastrada e use "Tentar de novo".',
  PROJECT_FOLDER_REFUSED: 'O Git recusou atualizar a Pasta do projeto e nada foi escrito. Resolva o que o Git apontou e use "Tentar de novo".',
  PROJECT_FOLDER_LANDING_UNVERIFIED: 'A fábrica não conseguiu confirmar o estado final da Pasta do projeto. Consulte a pasta e use "Reconciliar efeitos desta versão".',
  PROJECT_FOLDER_REPAIR_FAILED: 'A entrega foi interrompida antes de atualizar todos os arquivos da Pasta do projeto, e o reparo não conseguiu gravar ou remover os caminhos pendentes (um arquivo pode estar travado pelo IDE ou antivírus). Libere os arquivos listados e use "Tentar de novo".',
  PROJECT_FOLDER_REPAIR_REFUSED: 'A Pasta do projeto ficou em estado parcial, mas há caminhos que diferem tanto do pré-estado quanto da entrega aprovada; nenhuma edição sua foi alterada. Resolva os caminhos listados e use "Tentar de novo".',
  PROJECT_FOLDER_SUBMODULE_UNSUPPORTED: 'A entrega toca um submódulo Git (gitlink), o que não é suportado na Pasta do projeto. Nenhuma escrita foi iniciada.',
  PROJECT_FOLDER_SYMLINK_UNSUPPORTED: 'A entrega toca um symlink ou encontra um symlink/junction na Pasta do projeto, o que não é suportado. Nenhuma escrita foi iniciada.',
  PROJECT_FOLDER_NTFS_NAME_INVALID: 'A entrega contém nome ou caminho incompatível com o sistema de arquivos Windows (NTFS). Nenhuma escrita foi iniciada.',
  PROJECT_FOLDER_FILTER_UNSUPPORTED: 'A entrega toca caminho com atributo "filter" (como Git LFS) ou "working-tree-encoding", o que não é suportado na Pasta do projeto. Nenhuma escrita foi iniciada.',
  PROJECT_FOLDER_SPARSE_CHECKOUT: 'A Pasta do projeto está usando sparse checkout, o que não é suportado para aterrissagem. Desative o sparse checkout antes de tentar novamente.',
  DELIVERY_HOOKS_DIRECTORY_INVALID: 'O diretório gerenciado de hooks desativados não está vazio. Esvazie-o e tente concluir a entrega novamente.',
  DELIVERY_BRANCH_NOT_FOUND: 'A branch de destino não existe no repositório local. Confira o nome e disponibilize essa branch antes de concluir a entrega.',
  DELIVERY_BRANCH_INVALID: 'Informe um nome Git válido para a branch nova.',
  DELIVERY_BRANCH_EXISTS: 'Já existe uma branch com o nome digitado para a branch nova. Digite outro nome ou escolha Branch em checkout.',
  DELIVERY_BRANCH_COLLISION: 'A branch nova já existe na Pasta do projeto; a fábrica nunca grava numa branch existente. Use outro nome ou escolha Branch em checkout.',
  DELIVERY_BRANCH_PR_REQUIRES_NEW: 'A PR sempre parte de uma branch nova. Escolha Branch nova para publicar como PR.',
  PUSH_NOT_AUTHORIZED: 'O controlador não reconheceu a autorização para enviar a versão aprovada. Verifique se o controlador está atualizado e consulte novamente a tentativa.',
  MUTATION_NOT_AUTHORIZED: 'O controlador não reconheceu a autorização para publicar no GitHub. Verifique se o controlador está atualizado e consulte novamente a tentativa.',
  VALIDATION_FAILED: 'Revise os campos destacados e corrija os valores informados.',
  REQUEST_REJECTED: 'A solicitação não pôde ser aceita com os dados e o contexto atuais.',
  PAYLOAD_TOO_LARGE: 'O conteúdo enviado excede o limite permitido. Reduza o texto e tente novamente.',
  SESSION_REQUIRED: 'A sessão expirou. Atualize os dados antes de tentar novamente.',
  CSRF_INVALID: 'A sessão mudou. Atualize os dados antes de continuar.',
  STORAGE_UNAVAILABLE: 'O armazenamento local não está disponível. Tente novamente após consultar o estado atual.',
  REQUEST_TIMEOUT: 'A solicitação excedeu o prazo. Consulte o estado atual antes de repetir qualquer ação.',
  INTERNAL_ERROR: 'O controlador não conseguiu concluir a solicitação. Consulte o estado atual antes de tentar novamente.',
  ACCOUNT_UNOBSERVED: 'Vincule uma conta GitHub ativa em Configuração antes de continuar.',
  ACCOUNT_REQUIRED: 'Vincule uma conta GitHub ativa em Configuração antes de continuar.',
  ACCOUNT_NOT_CONFIGURED: 'Vincule uma conta GitHub ativa em Configuração antes de continuar.',
  ACCOUNT_MISMATCH: 'A conta ativa do GitHub difere da conta vinculada. Confira a conta em Configuração.',
  ACCOUNT_SWITCH_ATTEMPT_ACTIVE: 'A conta atual tem uma tentativa ativa. Consulte-a e aguarde o resultado antes de trocar a conta.',
  KANBAN_DIVERGENCE: 'O Status observado do quadro difere do mapeamento configurado. Revise Configuração e atualize o Status no GitHub.',
  SUMMARY_CHANGED: 'O resumo mudou. Revise os dados atuais antes de autorizar novamente.',
  BOARD_NOT_SYNCED: 'O Quadro deste projeto ainda não foi sincronizado. Sincronize e tente de novo.',
  STATUS_UNCHANGED: 'O card já está nessa coluna. Sincronize o Quadro para ver o Status atual.',
  STATUS_NOT_CONFIRMED: 'O GitHub não confirmou o novo Status. Sincronize o Quadro e confira a issue.',
  MOVE_INTERRUPTED: 'O movimento foi interrompido antes de terminar. Confira a issue no GitHub e arraste de novo se for o caso.',
  REORDER_INTERRUPTED: 'A reordenação foi interrompida antes de terminar. Confira o Quadro e arraste de novo se for o caso.',
  ISSUE_NOT_REORDERABLE: 'Só os cards de issue de Backlog e de Ready podem ser reordenados. Sincronize o Quadro e confira o card.',
  POSITION_NOT_CONFIRMED: 'O GitHub não confirmou a nova ordem. Sincronize o Quadro e confira o card.',
  POSITION_NOT_SENT: 'Não foi possível mudar a posição do card no GitHub.',
  EXECUTE_INTERRUPTED: 'O comando foi interrompido antes de terminar. Confira a issue no GitHub e execute de novo se for o caso.',
  PROJECTS_ROOT_REQUIRED: 'Confirme a pasta dos projetos em Configuração antes de continuar.',
  PROJECTS_ROOT_UNAVAILABLE: 'A pasta dos projetos não está acessível. Confira a montagem de ./projetos e verifique de novo.',
  PROFILE_ACTIVE_ATTEMPT_BLOCKED: 'Uma tentativa ativa usa este perfil. Aguarde o resultado antes de alterá-lo.',
  PROFILE_DELETE_BLOCKED: 'Um ou mais projetos ainda usam este perfil. Substitua-o nas configurações indicadas.',
  PROFILE_TYPE_CHANGE_BLOCKED: 'Um ou mais projetos usam este perfil neste papel. Substitua a seleção antes de mudar o tipo.',
  ARTIFACT_INTEGRITY_FAILED: 'A integridade da evidência não foi confirmada; o conteúdo foi recusado.',
  ARTIFACT_MISSING: 'A evidência não está disponível nesta versão.',
};

const factLabels: Readonly<Record<string, string>> = {
  expected_account_id: 'Conta esperada', observed_account_id: 'Conta observada', account_id: 'Conta vinculada',
  observed_host: 'Host observado', expected_host: 'Host esperado', expected_status_id: 'Status esperado', observed_status_id: 'Status observado', observed_at_ms: 'Observado em', profile_count: 'Perfis disponíveis',
  profile_counts: 'Perfis disponíveis por papel', implementer_profile_count: 'Perfis de Implementador',
  reviewer_profile_count: 'Perfis de Revisor', project_count: 'Projetos encontrados', eligible_count: 'Issues elegíveis',
  attempt_id: 'Tentativa', project_id: 'Projeto',
  operation_id: 'Operação', request_id: 'Solicitação',
  blocking_project_count: 'Projetos relacionados', blocking_project_ids: 'Projetos relacionados',
  resource_count: 'Recursos registrados', uncertain_count: 'Recursos sem confirmação', retry_at_ms: 'Próxima consulta permitida',
  revision: 'Revisão técnica', expected_revision: 'Revisão esperada', current_revision: 'Revisão atual',
  state: 'Estado técnico', phase: 'Etapa registrada', result: 'Resultado registrado', tracking: 'Acompanhamento registrado',
  status: 'Estado técnico', reason: 'Motivo registrado', code: 'Código técnico',
  id: 'Identificador técnico', round: 'Rodada', role: 'Papel', verdict: 'Parecer', declared_verdict: 'Parecer declarado',
  blocking: 'Impeditivo', category: 'Categoria', exit_code: 'Código de saída', duration_ms: 'Duração em milissegundos',
  passed: 'Aprovado', kind: 'Tipo de recurso', started_at_ms: 'Início', completed_at_ms: 'Conclusão', finished_at_ms: 'Término',
  producer_passage_id: 'Passagem do Implementador', delivery_id: 'Versão',
  criterion_id: 'Critério', finding_id: 'Achado', old_path: 'Caminho anterior', new_path: 'Caminho atual',
  content_identity: 'Identidade do conteúdo', base_sha: 'Referência da base', sha256: 'Verificação SHA-256',
  pendencias_de_medicao: 'Pendências de medição', requisitos_afetados: 'Requisitos associados', authorized_summary_hash: 'Hash do resumo autorizado',
};

export function operatorState(value: string | null | undefined): StateLabel {
  if (!value) return { label: 'Não informado', known: true };
  const label = stateLabels[value.toLocaleLowerCase('en').replace(/[.\s-]+/g, '_')];
  return label ? { label, known: true } : { label: 'Estado desconhecido', known: false };
}

const eventLabels: Readonly<Record<string, string>> = {
  'project.registered': 'Projeto cadastrado', 'project.configuration.updated': 'Configuração do projeto atualizada',
  'project.deletion.accepted': 'Exclusão do projeto autorizada',
  'settings.updated': 'Configuração geral atualizada', 'settings.onboarding.updated': 'Configuração inicial atualizada',
  'settings.account.bound': 'Conta GitHub vinculada', 'settings.account.switched': 'Conta GitHub alterada',
  'settings.time-defaults.updated': 'Prazos de execução atualizados',
  'preparation.created': 'Preparação criada', 'preparation.updated': 'Preparação atualizada',
  'attempt.accepted': 'Início da tentativa aceito', 'attempt.cancel.accepted': 'Cancelamento solicitado',
  'attempt.failed': 'Tentativa encerrada com falha', 'attempt.rejected': 'Tentativa reprovada',
  'attempt.authority-observed': 'Permissões da tentativa conferidas',
  'attempt.revalidate.accepted': 'Revalidação da tentativa solicitada',
  'attempt.icr-completed': 'Implementação e revisão concluídas', 'attempt.commit-completed': 'Entrega com commit concluída',
  'attempt.pr-completed': 'Entrega com pull request concluída',
  'passage-ready': 'Agente pronto para trabalhar', 'question-raised': 'Pergunta do agente recebida',
  'question-answer-receipt': 'Recebimento da resposta confirmado', 'result-accepted': 'Resultado do agente aceito',
  'tracking-lost': 'Acompanhamento do agente perdido', 'cleanup-updated': 'Limpeza dos recursos atualizada',
  'question.answer-recorded': 'Resposta ao agente registrada', 'question.answer-unknown': 'Entrega da resposta sem confirmação',
  'dispatch.failed': 'Falha ao iniciar o agente', 'active-time.expired': 'Prazo de execução esgotado',
  'capture.running': 'Captura da versão iniciada', 'capture.captured': 'Versão capturada',
  'capture.failed': 'Falha ao capturar a versão', 'capture.retry.accepted': 'Nova captura solicitada',
  'review.planned': 'Revisão planejada', 'review.workspace.ready': 'Ambiente da revisão pronto',
  'review.workspace.partial': 'Preparação do ambiente da revisão incompleta', 'correction.planned': 'Rodada de correção planejada',
  'diagnostic.interrupted': 'Verificação local interrompida',
  'publication.complete.accepted': 'Publicação solicitada', 'publication.reconcile.accepted': 'Conferência da publicação solicitada',
  'publication.authorize-upgrade.accepted': 'Ampliação do modo de entrega autorizada',
  'effect.intended': 'Ação de entrega preparada', 'effect.sent': 'Ação de entrega enviada',
  'effect.stage-superseded': 'Etapa de entrega substituída após nova validação',
  'attempt.created': 'Tentativa criada', 'attempt.started': 'Tentativa iniciada', 'attempt.interrupted': 'Tentativa interrompida',
  'attempt.cancel_requested': 'Cancelamento solicitado', 'attempt.cancelled': 'Tentativa cancelada', 'attempt.completed': 'Tentativa concluída',
  'attempt.result_accepted': 'Resultado registrado', 'attempt.delivery_captured': 'Versão capturada', 'attempt.reviewed': 'Revisão registrada',
  'attempt.published': 'Entrega concluída', 'attempt.retried': 'Nova tentativa criada',
  'settings.saved': 'Configuração geral atualizada', 'configuration.saved': 'Configuração do projeto atualizada',
  'profile.created': 'Perfil criado', 'profile.updated': 'Perfil atualizado', 'profile.deleted': 'Perfil removido',
  'queue.updated': 'Esteira atualizada',
  'question.created': 'Pergunta do agente registrada', 'question.answered': 'Resposta registrada', 'question.expired': 'Pergunta expirada',
  'diagnostic.accepted': 'Verificação aceita', 'diagnostic.completed': 'Verificação concluída',
  'scaffold.created': 'Criação de projeto iniciada', 'scaffold.reconciled': 'Criação de projeto reconciliada',
  'creation.accepted': 'Criação de projeto aceita', 'creation.completed': 'Criação de projeto concluída',
  'creation.stopped': 'Criação de projeto interrompida', 'creation.reconcile.accepted': 'Conferência da criação aceita',
  'creation.reconciled': 'Efeitos da criação conferidos',
  'publication.completed': 'Efeitos de entrega concluídos', 'publication.reconciled': 'Efeitos de entrega reconciliados',
  'project_import.accepted': 'Cadastro por URL aceito', 'project_import.completed': 'Cadastro por URL concluído', 'project_import.failed': 'Cadastro por URL falhou',
  'project_import.setup.committed': 'Cadastro por URL · Setup: commit local criado',
  'project_import.setup.files_preserved': 'Cadastro por URL · Setup: arquivos existentes preservados',
  'project_import.setup.labels_done': 'Cadastro por URL · Setup: rótulos confirmados',
  'project_import.setup.awaiting_choice': 'Cadastro por URL · Setup: aguardando escolha de Project',
  'project_import.setup.board_selected': 'Cadastro por URL · Setup: Project selecionado',
  'issue.settings-updated': 'Ajustes da issue salvos',
  'project.flow_setup.completed': 'Configurar fluxo: concluído', 'project.flow_setup.awaiting_choice': 'Configurar fluxo: aguardando escolha',
  'project.flow_setup.failed': 'Configurar fluxo: falhou',
  'project.storage_transition.accepted': 'Mudança da pasta do projeto: solicitada',
  'attempt.decision.accepted': 'Decisão do operador registrada', 'attempt.blocked': 'Tentativa bloqueada',
  'implementation.blocked': 'Implementação bloqueada', 'integration.planned': 'Integração planejada',
  'attempt.workspace-cleanup-completed': 'Limpeza do ambiente: concluída', 'attempt.workspace-cleanup-pending': 'Limpeza do ambiente: pendente',
  'workspace.starting': 'Ambiente da tentativa: iniciando',
};

const boardOperationLabels: Readonly<Record<string, string>> = {
  create_board: 'Criação do quadro Kanban', configure_status: 'Configuração das colunas do Kanban',
  link_repository: 'Vínculo do repositório ao Kanban', configure_view: 'Configuração da visualização Kanban',
  verify_board: 'Verificação do quadro Kanban',
};
const boardStateLabels: Readonly<Record<string, string>> = {
  accepted: 'solicitada', running: 'em andamento', sent: 'solicitação enviada ao GitHub',
  confirmed: 'confirmada', failed_known: 'falhou', unknown: 'resultado sem confirmação',
};

/** What an event says about the card the operator's command acted on; absent in the commands recorded before the Histórico kept the issue. */
export interface EventCommandContext { issueNumber?: number | undefined; destination?: string | undefined }

const commandResultLabels: Readonly<Record<string, Readonly<Record<string, { subject: string; result: string; generic: string }>>>> = {
  execute: {
    started: { subject: 'Executar', result: 'tentativa iniciada', generic: 'Executar: tentativa iniciada' },
    queued: { subject: 'Executar', result: 'entrou na Fila Ready', generic: 'Executar: na Fila Ready' },
    lost_race: { subject: 'Executar', result: 'outra pessoa assumiu antes', generic: 'Executar: outra pessoa assumiu antes' },
    failed: { subject: 'Executar', result: 'falhou', generic: 'Executar: falhou' },
  },
  status: {
    lost_race: { subject: 'Mover', result: 'outra pessoa assumiu antes', generic: 'Mover: outra pessoa assumiu antes' },
    failed: { subject: 'Mover', result: 'falhou', generic: 'Mover: falhou' },
  },
  reorder: {
    failed: { subject: 'Reordenar', result: 'falhou', generic: 'Reordenar: falhou' },
  },
};

/** The text of the event of an operator command on a card: with the issue ("#12 · Executar: …") when the command recorded it, generic otherwise. */
function commandEventLabel(kind: string, result: string, context: EventCommandContext): string | null {
  const issue = context.issueNumber;
  if (kind === 'status' && result === 'moved') return issue === undefined ? 'Card movido' : `#${issue} movida${context.destination ? ` para ${context.destination}` : ''}`;
  if (kind === 'reorder' && result === 'moved') return issue === undefined ? 'Card reordenado' : `#${issue} reordenada${context.destination ? ` em ${context.destination}` : ''}`;
  const label = commandResultLabels[kind]?.[result];
  if (!label) return null;
  return issue === undefined ? label.generic : `#${issue} · ${label.subject}: ${label.result}`;
}

export const projectImportStepLabels: Readonly<Record<string, string>> = {
  repository: 'Conferir repositório', reservation: 'Reservar pasta', clone: 'Clonar', verification: 'Verificar', registration: 'Registrar projeto', setup: 'Configurar engenharia',
};

export function operatorEventLabel(eventType: string, context: EventCommandContext = {}): string {
  const normalized = eventType.toLocaleLowerCase('en');
  if (normalized === 'issue.settings-updated' && context.issueNumber !== undefined) return `#${context.issueNumber} · ${eventLabels[normalized]!}`;
  if (eventLabels[normalized]) return eventLabels[normalized]!;
  const command = /^issue\.(execute|status|reorder)\.(\w+)$/.exec(normalized);
  const commandLabel = command && commandEventLabel(command[1]!, command[2]!, context);
  if (commandLabel) return commandLabel;
  const board = /^creation\.board\.(create_board|configure_status|link_repository|configure_view|verify_board)\.(accepted|running|sent|confirmed|failed_known|unknown)$/.exec(normalized);
  if (board) return `${boardOperationLabels[board[1]!]}: ${boardStateLabels[board[2]!]}`;
  const flowBoard = /^project\.flow_board\.(create_board|configure_status|link_repository|configure_view|verify_board)\.(accepted|running|sent|confirmed|failed_known|unknown)$/.exec(normalized);
  if (flowBoard) return `Configurar fluxo · Quadro: ${boardOperationLabels[flowBoard[1]!]} (${boardStateLabels[flowBoard[2]!]})`;
  const transition = /^(workspace|publication|effect)\.(\w+)$/.exec(normalized);
  if (transition && operatorState(transition[2]).known) {
    const subjects: Record<string, string> = { workspace: 'Ambiente da tentativa', publication: 'Publicação', effect: 'Ação de entrega' };
    return `${subjects[transition[1]!]}: ${operatorState(transition[2]).label}`;
  }
  const recovery = /^(resource\.remove|folder\.open|interaction\.open)\.(accepted|confirmed|failed|unknown)$/.exec(normalized);
  if (recovery) {
    const subjects: Record<string, string> = { 'resource.remove': 'Remoção de recurso', 'folder.open': 'Abertura da pasta', 'interaction.open': 'Abertura do terminal' };
    return `${subjects[recovery[1]!]}: ${operatorState(recovery[2]).label}`;
  }
  const step = /^creation\.(directory|files|git|baseline|registration)\.(not_started|running|confirmed|unknown)$/.exec(normalized);
  if (step) {
    const labels: Record<string, string> = { directory: 'Pasta do projeto', files: 'Arquivos do projeto', git: 'Repositório Git local', baseline: 'Commit inicial', registration: 'Cadastro do projeto' };
    return `${labels[step[1]!]}: ${operatorState(step[2]).label}`;
  }
  const importStep = /^project_import\.(repository|reservation|clone|verification|registration|setup)\.(not_started|running|confirmed|skipped|failed)$/.exec(normalized);
  if (importStep) return `Cadastro por URL · ${projectImportStepLabels[importStep[1]!]}: ${operatorState(importStep[2]).label}`;
  const importBoard = /^project_import\.board\.(create_board|configure_status|link_repository|configure_view|verify_board)\.(accepted|running|sent|confirmed|failed_known|unknown)$/.exec(normalized);
  if (importBoard) return `${boardOperationLabels[importBoard[1]!]}: ${boardStateLabels[importBoard[2]!]}`;
  return 'Evento sem descrição disponível';
}

export function isKnownOperatorEvent(eventType: string): boolean {
  return operatorEventLabel(eventType) !== 'Evento sem descrição disponível';
}

export function operatorCodeLabel(code: string): string {
  const configExit = /^SCAFFOLD_GIT_CONFIG_FAILED_EXIT_(\d+)$/.exec(code)?.[1];
  if (configExit) return `Falha ao consultar a configuração do Git (saída ${configExit})`;
  return codeLabels[code] ?? errorCopy[code] ?? 'Situação que precisa de atenção';
}

export function operatorFactLabel(key: string): string {
  const normalized = key.replace(/([A-Z])/g, '_$1').replace(/[\s.-]+/g, '_').toLocaleLowerCase('en').replace(/^_/, '');
  return factLabels[normalized] ?? factLabels[key] ?? 'Informação adicional';
}

function operatorFactValue(value: unknown): string {
  if (value === null || value === undefined) return 'Não observado';
  if (typeof value === 'boolean') return value ? 'Sim' : 'Não';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'Não observado';
  if (typeof value === 'string') {
    if (codeLabels[value]) return codeLabels[value]!;
    const state = operatorState(value);
    return state.known ? state.label : value;
  }
  if (Array.isArray(value)) return value.map(operatorFactValue).join(', ');
  return 'Informação indisponível';
}

export function operatorVisibleFactValue(key: string, value: unknown): string {
  const normalized = key.replace(/([A-Z])/g, '_$1').replace(/[\s.-]+/g, '_').toLocaleLowerCase('en').replace(/^_/, '');
  if (['state', 'status', 'phase', 'result', 'tracking', 'verdict', 'declared_verdict', 'capture_state', 'active_limit_state'].includes(normalized)) {
    return operatorState(typeof value === 'string' ? value : null).label;
  }
  return operatorFactValue(value);
}

/** What the refusals of an operator command say when the controller sent no message, by command: a move never speaks of executing. A message from the controller always wins, so these codes are not in `errorCopy`. */
const commandErrorCopy: Record<'execute' | 'move', Record<string, string>> = {
  execute: { ATTEMPT_ACTIVE: 'Esta issue já tem uma tentativa em andamento. Consulte-a antes de executar de novo.', ISSUE_CHANGED: 'A issue mudou, confira antes de executar.',
    ISSUE_NOT_EXECUTABLE: 'Este card não pode ser executado agora. Confira o selo de situação e sincronize o Quadro.' },
  move: { ATTEMPT_ACTIVE: 'Esta issue tem uma tentativa em andamento. Aguarde o resultado antes de mover o card.', ISSUE_CHANGED: 'A issue mudou, confira antes de mover o card.',
    ISSUE_NOT_EXECUTABLE: 'Este card não pode ser movido agora. Confira o selo de situação e sincronize o Quadro.',
    ISSUE_NOT_CLOSED: 'Só uma issue fechada pode ser levada para Done. Sincronize o Quadro e confira a issue.' },
};
export function commandErrorMessage(command: 'execute' | 'move', code: string): string {
  return commandErrorCopy[command][code] ?? operatorErrorMessage(code, '');
}

export function operatorErrorMessage(code: string, message: string, status?: number): string {
  const translated = errorCopy[code];
  if (translated) return translated;
  if (isPortugueseOperatorText(message)) return message;
  if (codeLabels[code]) return codeLabels[code]!;
  if (code.startsWith('PROFILE_')) return 'Revise o perfil e as referências de projeto antes de continuar.';
  if (code.startsWith('PROJECTS_ROOT_')) return 'Revise e confirme novamente a pasta dos projetos em Configuração.';
  if (status === 409 || code.includes('CONFLICT') || code.endsWith('_CHANGED')) return 'Os dados mudaram durante esta ação. Consulte o estado atual antes de continuar.';
  if (status === 412) return 'A configuração mudou desde a leitura. Consulte os dados atuais e revise sua edição.';
  if (status === 413) return 'O conteúdo enviado excede o limite permitido. Reduza o texto e tente novamente.';
  if (status === 404) return 'O item solicitado não está disponível no contexto atual.';
  if (status === 503 || code.endsWith('_UNAVAILABLE')) return 'O serviço local está indisponível. Consulte o estado atual e tente novamente.';
  if (status !== undefined && status >= 500) return 'O controlador não conseguiu concluir a solicitação. Consulte o estado atual antes de tentar novamente.';
  return 'A solicitação não pôde ser concluída. Consulte o estado atual antes de tentar novamente.';
}

export function diagnosticCopyFor(code: string, state: string, cause?: string | null, recovery?: string | null) {
  const configExit = /^SCAFFOLD_GIT_CONFIG_FAILED_EXIT_(\d+)$/.exec(code)?.[1];
  if (configExit) {
    const copy = diagnosticCopy.SCAFFOLD_GIT_CONFIG_FAILED!;
    return { ...copy, cause: `${copy.cause} Código de saída do Git: ${configExit}.` };
  }
  const known = diagnosticCopy[code];
  if (known) return ['PROJECT_NOT_READY', 'PROJECT_QUEUE_BLOCKED', 'PROJECT_REQUIRED', 'REMOTE_UNCONFIRMED', 'CODE_NOT_PUBLISHED', 'STATUS_MAPPING_INVALID'].includes(code) && cause && isPortugueseOperatorText(cause) ? { ...known, cause, ...(recovery && isPortugueseOperatorText(recovery) ? { nextAction: recovery } : {}) } : known;
  const status = operatorState(state);
  return {
    title: status.known && state.toLocaleLowerCase('en') === 'passed' ? 'Verificação concluída' : 'Atenção necessária',
    cause: cause && isPortugueseOperatorText(cause) ? cause : 'O controlador registrou uma situação que precisa de consulta.',
    nextAction: recovery && isPortugueseOperatorText(recovery) ? recovery : 'Atualize os dados deste contexto e tente novamente.',
  };
}

export function isPortugueseOperatorText(value: string): boolean {
  return /[áàâãéêíóôõúüç]|\b(não|nao|esta|está|foram|foi|consulte|verifique|abra|salve|escolha|configuração|tentativa|conta|pasta|perfil|solicitação|confira|mudou|mover|executar|arraste|sincronize|reabra)\b/i.test(value);
}
