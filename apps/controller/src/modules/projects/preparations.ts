import { Value } from '@sinclair/typebox/value';
import {
  PreparationChoices, nextFreeBranch, suggestDeliveryBranch,
  type ConfigurationView, type DeliveryBranchChoice, type EffectiveConfiguration, type Preparation, type StartAttempt, type StoredExecutionProfile,
  type PreparationRecord, type Prerequisite, type IssueContext,
} from '#contracts';
import { assessIssueReadiness, type GitHub } from '../github/index.js';
import { OperationError, type PreparationCommand, type Storage } from '../storage/index.js';
import { projectFolderBlocker, validBranch, type Workspaces } from '../workspaces/index.js';
import { validateProjectConfiguration, type CommandContext } from './index.js';
import { interpretIssue, preparationDigest, issueContentPrerequisite } from '../pipeline/index.js';
import { matchesObservedV3StatusMapping } from './status-mapping.js';

/** `manual`: the operator started it (Backlog or Ready, the account counts as the only assignee). Otherwise the automatic dispatch's rule: Ready and solely assigned. */
export interface StartOptions { manual?: boolean }
type PreparationObservation = Omit<Preparation, 'issue'> & { issue: IssueContext | null };

export interface PreparationDependencies {
  storage: Storage;
  github: Pick<GitHub, 'getIdentity' | 'getProject' | 'getIssueContextById'>;
  workspaces: Pick<Workspaces, 'inspectOrigin'> & Partial<Pick<Workspaces, 'projectFolderBranches' | 'inspectProjectFolder'>>;
}
function fail(status: 400 | 404 | 409 | 412 | 428 | 503, code: string, message: string): never { throw new OperationError(status, code, message); }
function prerequisite(code: string): Prerequisite {
  const content = issueContentPrerequisite(code);
  if (content) return content;
  if (code === 'OPEN_BLOCKERS') return { code,
    message: 'Esta issue tem dependências bloqueadoras abertas.',
    recovery: 'Conclua as dependências no GitHub e consulte a issue novamente antes de revisar e iniciar.' };
  if (code === 'PROJECT_FOLDER_MISSING') return { code,
    message: 'Este projeto não tem uma Pasta do projeto local confirmada para Commit local ou Pull request.',
    recovery: 'Em Configurar projeto, selecione a pasta que contém o clone deste repositório, salve e revise o resumo novamente.' };
  if (code === 'PROJECT_FOLDER_INVALID') return { code,
    message: 'A Pasta do projeto não é um clone deste repositório ou não pôde ser lida.',
    recovery: 'Em Configurar projeto, selecione a pasta que contém o clone deste repositório, salve e revise o resumo novamente.' };
  if (code === 'PROJECT_FOLDER_DETACHED_HEAD') return { code,
    message: 'A Pasta do projeto está em detached HEAD, sem branch em checkout para receber a entrega.',
    recovery: 'Faça checkout de uma branch local na Pasta do projeto e revise o resumo novamente.' };
  if (code === 'DELIVERY_BRANCH_EXISTS') return { code,
    message: 'Já existe uma branch com o nome digitado para a branch nova na Pasta do projeto.',
    recovery: 'Digite outro nome, volte ao nome sugerido ou escolha Branch em checkout para gravar o commit na branch existente.' };
  if (code === 'DELIVERY_BRANCH_INVALID') return { code,
    message: 'O nome digitado para a branch nova não é um nome de branch válido.',
    recovery: 'Use letras, números, "/", "-" ou "_", sem espaços, e revise o resumo novamente.' };
  if (code === 'PROFILE_COMPOSITION_REQUIRED') return { code,
    message: 'Um dos perfis ainda não tem instruções efetivas compatíveis.',
    recovery: 'Abra Configuração > Perfis, ajuste as instruções ao limite de 8.192 caracteres e salve o perfil antes de iniciar.' };
  if (code === 'PROFILE_TYPES_REQUIRED') return { code, message: 'É necessário manter ao menos um perfil ativo de cada papel para iniciar uma tentativa.',
    recovery: 'Abra Configuração > Perfis, crie um perfil ativo de Implementador e outro de Revisor e execute de novo.' };
  if (code === 'PROFILES_REQUIRED') return { code, message: 'O projeto não tem um perfil ativo de Implementador e de Revisor configurados.',
    recovery: 'Em Configurar projeto, escolha o Implementador e o Revisor padrão, ou escolha perfis nos ajustes da issue.' };
  if (code === 'PROFILE_REFERENCE_CHANGED') return { code, message: 'O perfil escolhido nos ajustes desta issue mudou ou não está mais disponível.',
    recovery: 'Abra a issue, escolha outro perfil ou volte ao padrão do projeto e execute de novo.' };
  if (code === 'ACCOUNT_UNOBSERVED') return { code, message: 'A conta do GitHub ainda não foi observada.', recovery: 'Conecte a conta do GitHub e confirme a identidade antes de executar.' };
  if (code === 'PROJECTS_ROOT_REQUIRED') return { code, message: 'A pasta dos projetos ainda não está configurada.', recovery: 'Configure a pasta dos projetos em Configuração e execute de novo.' };
  if (code === 'PROJECT_DELETION_PENDING') return { code, message: 'Este projeto tem uma exclusão pendente.',
    recovery: 'Acompanhe a exclusão deste projeto e aguarde sua conclusão.' };
  if (code === 'REMOTE_UNCONFIRMED') return { code, message: 'A origem GitHub do projeto ainda não foi confirmada.',
    recovery: 'Configure um remoto GitHub acessível e confirme que ele identifica o repositório deste projeto.' };
  if (code === 'CODE_NOT_PUBLISHED') return { code, message: 'O commit da branch-base ainda não está publicado e confirmado no GitHub.',
    recovery: 'Publique a branch-base no repositório configurado e consulte a preparação novamente.' };
  if (code === 'PROJECT_REQUIRED') return { code, message: 'O projeto ainda não tem um quadro GitHub vinculado.',
    recovery: 'Selecione um GitHub Project acessível, vincule o repositório e configure o campo Status.' };
  if (code === 'STATUS_MAPPING_INVALID') return { code, message: 'O quadro ou uma das cinco opções de Status configuradas não está acessível.',
    recovery: 'Confira o quadro, o campo Status e as cinco opções atuais na configuração do projeto.' };
  if (code === 'BASE_BRANCH_INVALID') return { code, message: 'A branch-base configurada não corresponde à branch confirmada no remoto.',
    recovery: 'Escolha uma branch existente e atualizada no repositório GitHub e salve a configuração.' };
  return { code, message: `Preparation requires attention: ${code}.`, recovery: 'Review the issue, account, committed base and configuration; refresh the preparation before starting.' };
}
function profileSnapshot(profile: StoredExecutionProfile) {
  const { profile_type: _profileType, ...snapshot } = profile;
  return { ...snapshot, guidance: redactProfileGuidance(snapshot.guidance) };
}
function redactProfileGuidance(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi, '[REDACTED PRIVATE KEY]')
    .replace(/(https?:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, '$1[REDACTED]@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED CREDENTIAL]')
    .replace(/\b(authorization|cookie|set-cookie|x-csrf-token|password|secret|token|api[_-]?key)\b\s*[:=]\s*(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]');
}
function effective(view: ConfigurationView, choices: PreparationChoices): { configuration: EffectiveConfiguration; reasons: string[] } {
  const overrides = choices.overrides; const reasons: string[] = [];
  function selectedProfileId(role: 'implementer' | 'reviewer'): string | null {
    const choice = overrides[`${role}_profile`];
    if (choice?.kind === 'value') return null;
    return choice?.kind === 'reference' ? choice.id : view.configuration[`${role}_profile_id`];
  }
  const implementerProfileId = selectedProfileId('implementer');
  const reviewerProfileId = selectedProfileId('reviewer');
  const sharedProfileId = implementerProfileId !== null && implementerProfileId === reviewerProfileId ? implementerProfileId : null;
  function profile(role: 'implementer' | 'reviewer') {
    const choice = overrides[`${role}_profile`];
    if (choice?.kind === 'value') return { ...structuredClone(choice.profile), guidance: redactProfileGuidance(choice.profile.guidance), composition_version: 1 };
    const id = selectedProfileId(role);
    const found = view.profiles.find((candidate) => candidate.id === id);
    if (found && found.profile_type !== role && id !== sharedProfileId) {
      reasons.push(choice ? 'PROFILE_TYPE_MISMATCH' : 'PROJECT_PROFILE_TYPE_MISMATCH');
      return null;
    }
    if (!found || (choice?.kind === 'reference' && found.revision !== choice.revision)) {
      reasons.push(choice ? 'PROFILE_REFERENCE_CHANGED' : 'PROFILES_REQUIRED'); return null;
    }
    if (found.composition_version !== 1) { reasons.push('PROFILE_COMPOSITION_REQUIRED'); return null; }
    return structuredClone(profileSnapshot(found));
  }
  const { id: _id, project_id: _projectId, revision: _revision, created_at_ms: _created, ...project } = view.configuration;
  const config = { ...project, base_branch: overrides.base_branch ?? project.base_branch,
    correction_limit: overrides.correction_limit ?? project.correction_limit, default_delivery_mode: choices.delivery_mode };
  validateProjectConfiguration(config);
  return { reasons, configuration: {
    configuration: config, project_revision_id: view.configuration.id, settings_revision: view.settings.revision,
    implementer_profile: profile('implementer'), reviewer_profile: profile('reviewer'),
    time_defaults: overrides.time_defaults ?? view.settings.time_defaults,
    artifact_policy: overrides.artifact_policy ?? view.settings.artifact_policy,
    guidance: [project.guidance, choices.guidance].filter(Boolean).join('\n'),
    origins: { base_branch: overrides.base_branch !== undefined ? 'preparation' : 'project',
      implementer_profile: overrides.implementer_profile ? 'preparation' : 'project', reviewer_profile: overrides.reviewer_profile ? 'preparation' : 'project',
      correction_limit: overrides.correction_limit !== undefined ? 'preparation' : 'project',
      time_defaults: overrides.time_defaults ? 'preparation' : 'global',
      artifact_policy: overrides.artifact_policy ? 'preparation' : 'global', guidance: choices.guidance ? 'preparation' : 'project', delivery_mode: 'preparation' },
    // Limpeza do ambiente only follows a Commit or PR delivery; ICR keeps the workspace with the undelivered files.
    cleanup_workspace: choices.delivery_mode !== 'icr' && (overrides.cleanup_workspace ?? project.cleanup_workspace ?? false),
  } };
}
/** Branch de entrega kind of the attempt: none in ICR, always a branch nova in PR, else the choice of the Ajustes da issue or the project default. */
function deliveryKind(choices: PreparationChoices, config: EffectiveConfiguration['configuration']): DeliveryBranchChoice['kind'] | null {
  if (choices.delivery_mode === 'icr') return null;
  return choices.delivery_mode === 'pr' ? 'new' : choices.overrides.delivery_branch?.kind ?? config.delivery_branch?.kind ?? 'new';
}
/**
 * Branch de entrega of the attempt. The branch em checkout is the one the Pasta do projeto has checked out now; the attempt starts from its tip.
 * A suggested name in use moves to the next free suffix; a typed one in use blocks the start.
 */
function deliveryBranch(choices: PreparationChoices, kind: DeliveryBranchChoice['kind'], checkout: string | null, config: EffectiveConfiguration['configuration'],
  issue: { number: number; title: string }, branches: readonly string[] | null, reasons: string[]): DeliveryBranchChoice {
  const override = choices.overrides.delivery_branch;
  if (kind === 'existing') return { kind, name: checkout ?? config.base_branch };
  const suggested = suggestDeliveryBranch(issue.number, issue.title);
  const typed = override?.kind === 'new' ? override.name?.trim() : undefined;
  if (!typed) return { kind, name: nextFreeBranch(suggested, branches ?? []), name_origin: 'suggested', suggested_name: suggested };
  if (!validBranch(typed)) reasons.push('DELIVERY_BRANCH_INVALID');
  else if (branches?.some(branch => branch.toLowerCase() === typed.toLowerCase())) reasons.push('DELIVERY_BRANCH_EXISTS');
  return { kind, name: typed, name_origin: 'typed', suggested_name: suggested };
}
function effects(mode: PreparationChoices['delivery_mode']): Preparation['effects_preview'] {
  return [
    { kind: 'clone', requested: true, description: 'Create an independent implementation clone from the fixed committed base.' },
    { kind: 'execute', requested: true, description: 'Run implementation, checks and independent review in owned environments.' },
    { kind: 'local_commit', requested: mode !== 'icr', description: 'Create a local delivery commit after approval, when there is a delta.' },
    { kind: 'push', requested: mode === 'pr', description: 'Push the approved version to its own remote branch.' },
    { kind: 'pull_request', requested: mode === 'pr', description: 'Create a pull request for the approved version when applicable.' },
    { kind: 'issue_comment', requested: mode !== 'pr', description: 'Record the delivery result in an issue comment for modes without a pull request.' },
    { kind: 'issue_body', requested: true, description: 'Check the approved criteria in the issue body after delivery, without unchecking or rewriting other text.' },
    { kind: 'project_status', requested: true, description: 'Project the attempt progress and completed delivery to the configured Project.' },
  ];
}

export function createPreparations({ storage, github, workspaces }: PreparationDependencies) {
  /**
   * What the Pasta do projeto, the remote and the base branch say about starting an issue: no read of the issue, so it also serves the check
   * that precedes every GitHub write of Executar.
   */
  async function inspectLocal(view: ConfigurationView, record: PreparationChoices, resolved: { configuration: EffectiveConfiguration; reasons: string[] }) {
    const config = resolved.configuration.configuration;
    const kind = deliveryKind(record, config);
    const lands = kind !== null && config.source.kind === 'local';
    // Invalid or detached Pasta do projeto stops the start before any agent runs; the branch em checkout is the attempt's base.
    const folder = lands && config.source.repository_id && config.source.repository_url && workspaces.inspectProjectFolder
      ? await workspaces.inspectProjectFolder(config.source.location, config.source.repository_id, config.source.repository_url) : null;
    const checkout = folder?.checkout?.kind === 'branch' ? folder.checkout.name : null;
    const originBranch = kind === 'existing' && checkout ? checkout : config.base_branch;
    const [origin, branches] = await Promise.all([
      workspaces.inspectOrigin({ source: { kind: config.source.kind, location: config.source.location }, baseBranch: originBranch }),
      lands ? workspaces.projectFolderBranches?.(config.source.location) ?? Promise.resolve(null) : Promise.resolve(null),
    ]);
    const reasons = [...resolved.reasons];
    const folderBlocker = folder && projectFolderBlocker(folder);
    if (folderBlocker) reasons.push(folderBlocker);
    if (config.source.kind === 'github' && kind !== null) reasons.push('PROJECT_FOLDER_MISSING');
    if (view.prerequisites.some(item => item.code === 'PROJECT_DELETION_PENDING')) reasons.push('PROJECT_DELETION_PENDING');
    if (!view.settings.account_id) reasons.push('ACCOUNT_UNOBSERVED');
    if (!view.settings.projects_root) reasons.push('PROJECTS_ROOT_REQUIRED');
    const remoteConfirmed = origin.state === 'identified' && Boolean(origin.remote?.confirmed && origin.remote.repository && config.source.repository_id &&
      origin.remote.repository.id === config.source.repository_id && !origin.remote.repository.isArchived);
    if (!remoteConfirmed) reasons.push('REMOTE_UNCONFIRMED');
    const basePublished = remoteConfirmed && Boolean(origin.base && (origin.base.observedFrom === 'local' || origin.remote?.branch && origin.base.branch === originBranch &&
      origin.remote.branch.name === originBranch && origin.remote.branch.repositoryId === config.source.repository_id &&
      origin.remote.branch.sha === origin.base.sha));
    if (remoteConfirmed && !basePublished) reasons.push('CODE_NOT_PUBLISHED');
    for (const diagnostic of origin.diagnostics) {
      if (['LOCAL_CHANGES_EXCLUDED', 'PROJECT_REQUIRED', 'REMOTE_MISSING', 'REMOTE_UNCONFIRMED', 'BRANCH_NOT_FOUND', 'BASE_UNCONFIRMED', 'REMOTE_MISMATCH'].includes(diagnostic.code)) continue;
      if (diagnostic.code === 'BRANCH_INVALID') { reasons.push('BASE_BRANCH_INVALID'); continue; }
      reasons.push(diagnostic.code);
    }
    return { kind, checkout, branches, origin, reasons };
  }
  async function observe(record: PreparationRecord, view: ConfigurationView, options: StartOptions = {}): Promise<PreparationObservation> {
    const resolved = effective(view, record); const config = resolved.configuration.configuration;
    const [identity, issueResult, local, project] = await Promise.all([
      github.getIdentity(), github.getIssueContextById(record.issue_id), inspectLocal(view, record, resolved),
      config.github_project ? github.getProject(config.github_project.id) : Promise.resolve(null),
    ]);
    const { kind, checkout, branches, origin } = local;
    const issue = issueResult.state === 'complete' && issueResult.data && 'repository' in issueResult.data ? issueResult.data : null;
    const reasons = [...local.reasons];
    if (issue) resolved.configuration.delivery_branch = kind === null ? null : deliveryBranch(record, kind, checkout, config, issue, branches, reasons);
    if (identity.state !== 'complete' || !identity.data || issueResult.state !== 'complete') reasons.push('READ_INCOMPLETE');
    if (identity.data && identity.data.id !== view.settings.account_id) reasons.push('ACCOUNT_CHANGED');
    if (record.project_revision_id !== view.configuration.id) reasons.push('PROJECT_CONFIGURATION_CHANGED');
    if (!config.github_project) reasons.push('PROJECT_REQUIRED');
    if (project && config.github_project) {
      reasons.push(...assessIssueReadiness({ identity, issue: issueResult, project,
        expectedAccountId: view.settings.account_id ?? '', repositoryId: config.source.repository_id ?? '',
        projectId: config.github_project.id, statusFieldId: config.github_project.status_field_id,
        ...(options.manual ? { manualStart: { backlogOptionId: config.github_project.status_option_ids.backlog } } : {}),
        readyOptionId: record.previous_attempt_id ? issue?.memberships.find(m => m.projectId === config.github_project?.id)?.statusValues.find(v => v.fieldId === config.github_project?.status_field_id)?.optionId ?? config.github_project.status_option_ids.ready : config.github_project.status_option_ids.ready }).reasons);
      if (project.data?.project.owner.id !== config.github_project.owner_id) reasons.push('PROJECT_OWNER_MISMATCH');
      if (!project.data || !matchesObservedV3StatusMapping(config.github_project, project.data)) reasons.push('STATUS_MAPPING_INVALID');
    }
    if (!issue || issue.id !== record.issue_id || issue.repository.id !== config.source.repository_id) reasons.push('ISSUE_CONTEXT_INVALID');
    if (issue?.repository.isArchived) reasons.push('REPOSITORY_ARCHIVED');
    const criteria = interpretIssue(issue ?? { title: '', body: '' }); reasons.push(...criteria.reasons);
    // This sprint provides a reviewable preview, never an accepted start without an executor.
    reasons.push('EXECUTOR_REVALIDATION_REQUIRED');
    const diagnostics = [...identity.diagnostics, ...issueResult.diagnostics, ...(project?.diagnostics ?? []), ...origin.githubDiagnostics];
    if (record.previous_attempt_id) {
      storage.validatePreviousAttempt(record.previous_attempt_id, record.project_id, record.issue_id, record.id);
    }
    const prerequisites = [...new Set(reasons)].map(prerequisite);
    const effectsPreview = effects(record.delivery_mode);
    const baseSha = origin.base?.sha ?? null;
    const summaryHash = preparationDigest({ version: 1, preparation: [record.id, record.revision, record.project_revision_id],
      account: [view.settings.account_id, identity.state, identity.data?.id ?? null],
      issue: issue ? { id: issue.id, number: issue.number, url: issue.url, title: issue.title, repositoryId: issue.repository.id,
        objective: criteria.objective, criteriaDigest: criteria.digest, references: issue.references,
        state: issue.state, assignees: issue.assignees.map((a) => a.id).sort(), blockers: issue.blockers, memberships: issue.memberships } : null,
      baseSha, configuration: resolved.configuration, deliveryMode: record.delivery_mode,
      effectsPreview, prerequisites });
    return { ...record, prerequisites, effective_configuration: resolved.configuration, criteria_preview: criteria, effects_preview: effectsPreview,
      issue, base_sha: baseSha, summary_hash: summaryHash, diagnostics,
      retry_at_ms: [identity.retryAtMs, issueResult.retryAtMs, project?.retryAtMs, origin.retryAtMs].reduce<number | null>((max, value) => value === null || value === undefined ? max : Math.max(max ?? 0, value), null),
      can_start: false };
  }
  async function getPreparation(id: string, options: StartOptions = {}) {
    const saved = storage.getPreparation(id); const config = storage.getConfiguration(saved.view.project_id);
    const preparation = await observe(saved.view, config.view, options);
    // An old async response is never presented as the current saved revision.
    if (storage.getPreparation(id).etag !== saved.etag || storage.getConfiguration(saved.view.project_id).etag !== config.etag) {
      fail(412, 'REVISION_CONFLICT', 'Preparation or configuration changed during the query. Reload current data.');
    }
    return { view: { preparation, event_cursor: saved.eventCursor }, etag: saved.etag };
  }
  async function save(command: Extract<PreparationCommand, { kind: 'preparation.create' }>, options: StartOptions) {
    const recovered = storage.recoverPreparationCommand(command);
    if (recovered) {
      if (!recovered.receipt) fail(503, 'OPERATION_NOT_DURABLE', 'Preparation receipt is unavailable.');
      return { ...await getPreparation(recovered.resource.id, options), operationId: recovered.operation_id, receipt: recovered.receipt };
    }
    const projectId = command.projectId;
    const config = storage.getConfiguration(projectId);
    const deletion = config.view.prerequisites.find(item => item.code === 'PROJECT_DELETION_PENDING');
    if (deletion) throw new OperationError(409, deletion.code, deletion.message, { recovery: deletion.recovery });
    const choices: PreparationChoices = command.body;
    if (choices.previous_attempt_id) storage.validatePreviousAttempt(choices.previous_attempt_id, projectId, choices.issue_id);
    const resolved = effective(config.view, choices);
    if (resolved.reasons.includes('PROFILE_REFERENCE_CHANGED')) fail(409, 'PROFILE_REFERENCE_CHANGED', 'The exact selected profile revision is unavailable.');
    if (resolved.reasons.includes('PROFILE_TYPE_MISMATCH') || resolved.reasons.includes('PROJECT_PROFILE_TYPE_MISMATCH')) {
      fail(409, 'PROFILE_TYPE_MISMATCH', 'As escolhas de Implementador e Revisor precisam usar perfis do papel correspondente.');
    }
    const issue = await github.getIssueContextById(choices.issue_id);
    if (issue.state === 'invalid_input') fail(400, 'NOT_AN_ISSUE', 'Select an accessible GitHub issue by its node ID.');
    if (issue.state !== 'complete' || !issue.data) fail(issue.state === 'inaccessible' ? 404 : 503, 'ISSUE_UNAVAILABLE', 'A complete issue observation is required to save this selection.');
    if (!('repository' in issue.data) || issue.data.id !== choices.issue_id) fail(400, 'NOT_AN_ISSUE', 'Select an executable issue rather than a pull request or draft.');
    if (!config.view.configuration.source.repository_id || issue.data.repository.id !== config.view.configuration.source.repository_id) fail(409, 'REPOSITORY_MISMATCH', 'The selected issue must belong to the configured repository.');
    const operation = storage.savePreparation({ command, configurationETag: config.etag });
    if (!operation.receipt || operation.state !== 'succeeded') fail(503, 'OPERATION_NOT_DURABLE', 'The preparation could not be confirmed.');
    return { ...await getPreparation(operation.resource.id, options), operationId: operation.operation_id, receipt: operation.receipt };
  }
  async function createPreparation(projectId: string, body: PreparationChoices, context: CommandContext, options: StartOptions = {}) {
    if (!Value.Check(PreparationChoices, body)) fail(400, 'PREPARATION_INVALID', 'Preparation choices are invalid.');
    return save({ ...context, kind: 'preparation.create', projectId, body }, options);
  }
  /** The choices of a start: the project default with the Ajustes da issue applied. Execution profiles are referenced by their latest version. */
  function choicesFor(projectId: string, issueId: string, previousAttemptId?: string): PreparationChoices {
    const view = storage.getConfiguration(projectId).view;
    const saved = storage.getIssueSettings(projectId, issueId).saved;
    const overrides: PreparationChoices['overrides'] = {};
    for (const role of ['implementer', 'reviewer'] as const) {
      const id = saved?.[`${role}_profile_id`] ?? null;
      if (id === null) continue;
      const profile = view.profiles.find(candidate => candidate.id === id);
      if (!profile) throw new OperationError(409, 'PROFILE_NOT_FOUND', 'O perfil escolhido nos ajustes desta issue não está mais disponível.', {
        facts: { profile_role: role, profile_id: id }, recovery: 'Abra a issue, escolha outro perfil ou volte ao padrão do projeto e execute de novo.' });
      overrides[`${role}_profile`] = { kind: 'reference', id, revision: profile.revision };
    }
    if (saved?.delivery_branch) overrides.delivery_branch = saved.delivery_branch;
    return { issue_id: issueId, delivery_mode: saved?.delivery_mode ?? view.configuration.default_delivery_mode, guidance: saved?.guidance ?? '', overrides,
      ...(previousAttemptId ? { previous_attempt_id: previousAttemptId } : {}) };
  }
  return {
    getPreparation,
    async prepareDecisionSuccessor(attemptId: string, role: 'implementer' | 'reviewer', profileId: string, profileRevision: number) {
      const attempt = storage.getAttempt(attemptId); const block = storage.getAttemptBlock(attemptId);
      if (attempt.result !== null || attempt.suspension !== 'CORRECTION_BLOCKED' || !block || !attempt.deliveryId) {
        fail(409, 'ATTEMPT_DECISION_NOT_CURRENT', 'The attempt no longer has a current correction block.');
      }
      const capture = storage.getAttemptCapture(attemptId); const previous = storage.getPreparation(capture.preparationId).view;
      const config = storage.getConfiguration(previous.project_id);
      const choices: PreparationChoices = {
        issue_id: capture.issue.id, delivery_mode: previous.delivery_mode, guidance: previous.guidance,
        overrides: { ...previous.overrides, [`${role}_profile`]: { kind: 'reference', id: profileId, revision: profileRevision },
          correction_limit: capture.configuration.configuration.correction_limit },
        previous_attempt_id: attemptId,
      };
      const selectedProfile = config.view.profiles.find(profile => profile.id === profileId);
      if (!selectedProfile || selectedProfile.profile_type !== role) fail(409, 'PROFILE_TYPE_MISMATCH', 'O perfil escolhido não corresponde ao papel solicitado.');
      if (selectedProfile.revision !== profileRevision) fail(409, 'PROFILE_REFERENCE_CHANGED', 'A revisão exata do perfil selecionado não está mais atual.');
      const resolved = effective(config.view, choices);
      if (resolved.reasons.includes('PROFILE_REFERENCE_CHANGED')) fail(409, 'PROFILE_REFERENCE_CHANGED', 'A revisão exata do perfil selecionado não está mais atual.');
      if (resolved.reasons.includes('PROFILE_TYPE_MISMATCH') || resolved.reasons.includes('PROJECT_PROFILE_TYPE_MISMATCH')) {
        fail(409, 'PROFILE_TYPE_MISMATCH', 'O perfil escolhido não corresponde ao papel solicitado.');
      }
      const issue = await github.getIssueContextById(capture.issue.id);
      if (issue.state === 'invalid_input') fail(400, 'NOT_AN_ISSUE', 'The successor must reference the captured issue.');
      if (issue.state !== 'complete' || !issue.data) fail(issue.state === 'inaccessible' ? 404 : 503, 'ISSUE_UNAVAILABLE', 'A complete issue observation is required to prepare the successor.');
      if (!('repository' in issue.data) || issue.data.id !== capture.issue.id || issue.data.repository.id !== config.view.configuration.source.repository_id) {
        fail(409, 'REPOSITORY_MISMATCH', 'The successor must remain on the captured issue and repository.');
      }
      if (storage.getAttempt(attemptId).revision !== attempt.revision || storage.getConfiguration(previous.project_id).etag !== config.etag ||
        storage.getAttemptBlock(attemptId)?.id !== block.id) fail(412, 'REVISION_CONFLICT', 'The attempt or project changed while preparing its successor.');
      return { projectId: previous.project_id, configurationETag: config.etag, body: choices };
    },
    createPreparation,
    /** The internal Preparação of a start (Executar or the automatic dispatch): the project default with the Ajustes da issue, ready for `startAttempt`. */
    async prepareStart(projectId: string, body: PreparationChoices, context: CommandContext, options: StartOptions = {}) {
      const saved = await createPreparation(projectId, body, context, options);
      const preparation = saved.view.preparation;
      const startAttempt: StartAttempt = {
        preparationId: preparation.id,
        preparationRevision: preparation.revision,
        authorizedSummaryHash: preparation.summary_hash,
        authorized: true,
      };
      return {
        body: startAttempt,
        expectedRevision: saved.etag,
        operationId: saved.operationId,
        receipt: saved.receipt,
      };
    },
    choicesFor,
    /**
     * The local prerequisites of a start (active profiles, the profile of the Ajustes, Pasta do projeto, published base branch, delivery mode compatible with
     * the origin): checked before Executar writes anything to GitHub. Empty when the start may go on.
     */
    async checkStart(projectId: string, issueId: string): Promise<Prerequisite[]> {
      const view = storage.getConfiguration(projectId).view;
      const counts = storage.getGlobalConfiguration().view.profile_counts;
      const reasons: string[] = [];
      if (counts.implementer === 0 || counts.reviewer === 0) reasons.push('PROFILE_TYPES_REQUIRED');
      let choices: PreparationChoices;
      try { choices = choicesFor(projectId, issueId); }
      catch (error) { if (error instanceof OperationError) return [{ code: error.code, message: error.message, recovery: error.details?.recovery ?? '' }]; throw error; }
      const resolved = effective(view, choices);
      const local = await inspectLocal(view, choices, resolved);
      reasons.push(...local.reasons);
      // A typed branch name the Pasta do projeto already has, or an invalid one, also stops the start.
      if (local.kind !== null) deliveryBranch(choices, local.kind, local.checkout, resolved.configuration.configuration, { number: 1, title: '' }, local.branches, reasons);
      return [...new Set(reasons)].map(prerequisite);
    },
    async revalidateSummary(input: { preparationId: string; preparationRevision: number; authorizedSummaryHash: string }, options: StartOptions = {}) {
      const current = await getPreparation(input.preparationId, options);
      if (current.view.preparation.revision !== input.preparationRevision || current.view.preparation.summary_hash !== input.authorizedSummaryHash) {
        const blocker = current.view.preparation.prerequisites.find(item => item.code === 'OPEN_BLOCKERS');
        if (blocker) throw new OperationError(409, 'SUMMARY_CHANGED', blocker.message, { recovery: blocker.recovery });
        fail(409, 'SUMMARY_CHANGED', 'The material start summary changed. Review the current preparation.');
      }
      return current;
    },
  };
}
export type Preparations = ReturnType<typeof createPreparations>;
