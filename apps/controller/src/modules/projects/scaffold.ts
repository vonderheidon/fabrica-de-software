import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CreateScaffold, ScaffoldInput, type CreationBoardOperation, type CreationBoardOperationKind, type EffectIdentity, type EffectView, type ScaffoldOptions, type ScaffoldPlan, type ScaffoldPlanned, type Prerequisite } from '#contracts';
import { OperationError, type Storage } from '../storage/index.js';
import type { GitHub, GitHubBeforeSendContext } from '../github/index.js';
import { ScaffoldWorkspaceError, validateScaffoldBranch, type Workspaces } from '../workspaces/index.js';
import type { ProjectsFolder } from './projects-folder.js';
import { engineeringSummary, fileDigest, loadScaffoldCatalog, renderEngineering, renderScaffoldReadme, scaffoldDigest } from './scaffold-resources.js';
import { loadSetupTemplates, setupLabels } from './matt-setup.js';

export interface ScaffoldDependencies {
  storage: Storage;
  github: Pick<GitHub, 'getIdentity'> & Partial<Pick<GitHub, 'scaffoldRemoteCapability' | 'inspectScaffoldRemote' | 'createScaffoldRepository' | 'reconcileScaffoldRepository' | 'describeScaffoldRepository' | 'scaffoldBoardCapability' | 'ensureScaffoldLabels' | 'createBoardOperation' | 'reconcileBoardOperation'>>;
  workspaces: Pick<Workspaces, 'scaffoldCapability' | 'inspectScaffoldDestination' | 'createLocalScaffold'> & Partial<Pick<Workspaces, 'executeScaffoldGit' | 'reconcileScaffoldGit'>>;
  projectsFolder: Pick<ProjectsFolder, 'path' | 'status'>;
  logFailure: (code: string) => void;
  resourcesDirectory?: string;
  /** The user plugins directory of OMP, where the setup templates of the Matt Pocock skills are read from (ADR-0003). */
  pluginsDirectory: string;
}
export function createScaffold({ storage, github, workspaces, projectsFolder, logFailure, resourcesDirectory, pluginsDirectory }: ScaffoldDependencies) {
  const jobs = new Set<Promise<void>>(); let closing = false;
  const account = async (context?: GitHubBeforeSendContext) => {
    const observed = await github.getIdentity();
    context?.assertActive();
    return { state: observed.state, id: observed.state === 'complete' ? observed.data?.id ?? null : null, login: observed.state === 'complete' ? observed.data?.login ?? null : null };
  };
  const prerequisites = (): Prerequisite[] => {
    const result: Prerequisite[] = [];
    if (!storage.getSettings().projects_root) result.push({ code: 'PROJECTS_ROOT_REQUIRED', message: 'Configure a local projects root.', recovery: 'Save an accessible projects root in settings.' });
    const capability = workspaces.scaffoldCapability();
    if (!capability.available) result.push({ code: capability.reason_code ?? 'CONTEXT_UNAVAILABLE', message: capability.reason ?? 'Git context unavailable.', recovery: capability.recovery ?? 'Start the authorized host.' });
    return result;
  };
  async function plan(input: import('#contracts').ScaffoldInput): Promise<ScaffoldPlanned> {
    if (!Value.Check(ScaffoldInput, input) || !input.name.trim() || !input.boardName.trim()) {
      throw new OperationError(400, 'SCAFFOLD_INPUT_INVALID', 'Remote creation requires remote_push and an explicit board name.');
    }
    input = { ...input, triageEnabled: true };
    if (!github.inspectScaffoldRemote || !github.createScaffoldRepository || !github.reconcileScaffoldRepository ||
        !github.scaffoldBoardCapability || !github.ensureScaffoldLabels || !github.createBoardOperation || !github.reconcileBoardOperation || !workspaces.executeScaffoldGit || !workspaces.reconcileScaffoldGit) {
      throw new OperationError(409,'CREATION_MODE_UNAVAILABLE','The authorized remote scaffold adapters are unavailable.');
    }
    try { validateScaffoldBranch(input.baseBranch); }
    catch { throw new OperationError(400, 'SCAFFOLD_BRANCH_INVALID', 'Select a valid Git branch name.'); }
    const configuration = storage.getGlobalConfiguration(); const s = configuration.view.settings;
    if (!s.projects_root) throw new OperationError(409, 'PROJECTS_ROOT_REQUIRED', 'Configure the local projects root before planning.');
    const folder = await projectsFolder.status();
    if (folder.state !== 'ready') throw new OperationError(409, folder.diagnostic?.code ?? 'PROJECTS_FOLDER_UNAVAILABLE', folder.diagnostic?.message ?? 'A Pasta dos projetos não está acessível.');
    const catalog = await loadScaffoldCatalog(resourcesDirectory); const template = catalog.templates.find(t => t.id === input.templateId);
    if (!template || template.digest !== input.templateDigest) throw new OperationError(409, 'SCAFFOLD_TEMPLATE_CHANGED', 'The selected template changed or is unavailable. Reload options.');
    const destination = await workspaces.inspectScaffoldDestination(projectsFolder.path, input.destinationRelative).catch(error => {
      throw new OperationError(409, error instanceof ScaffoldWorkspaceError ? error.code : 'SCAFFOLD_DESTINATION_UNAVAILABLE', 'The new destination is unavailable, exists or redirects outside the configured root.');
    });
    const { files, instructionFile } = renderEngineering(template.id === 'engineering.v1' ? renderScaffoldReadme(template.files, input) : template.files, await loadSetupTemplates(pluginsDirectory));
    const observed = await account();
    let ownerLogin: string | undefined;
    if (observed.state !== 'complete' || !s.account_id || observed.id !== s.account_id) throw new OperationError(409,'SCAFFOLD_ACCOUNT_CHANGED','Observe the configured account before remote creation.');
    if (!github.scaffoldRemoteCapability?.(input.remote,s.account_id,true).available) throw new OperationError(409,'CREATION_TARGET_NOT_AUTHORIZED','The trusted host has not authorized this exact remote target and effects.');
    if (!github.scaffoldBoardCapability?.(input.remote.ownerId,input.remote,s.account_id).available) throw new OperationError(409,'BOARD_TARGET_NOT_AUTHORIZED','The trusted host has not authorized GitHub Projects for this creation.');
    const remote = await github.inspectScaffoldRemote!(input.remote,s.account_id);
    if (remote.state !== 'complete' || !remote.data) throw new OperationError(409,'SCAFFOLD_REMOTE_UNAVAILABLE','The remote owner and name could not be completely observed.');
    if (remote.data.repositoryId) throw new OperationError(409,'SCAFFOLD_REMOTE_EXISTS','The selected repository already exists and will not be adopted.');
    ownerLogin = remote.data.ownerLogin;
    if (configuration.etag !== storage.getGlobalConfiguration().etag) throw new OperationError(409, 'SCAFFOLD_PLAN_CHANGED', 'Configuration changed while planning. Review a new plan.');
    const value: ScaffoldPlan = { formatVersion: 1, input, installationId: s.installation_id, settingsETag: configuration.etag,
      ...destination, templateDigest: template.digest, files: files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content), sha256: fileDigest(f.content) })),
      engineering: engineeringSummary(instructionFile), account: observed, ownerId: input.remote.ownerId, ...(ownerLogin ? { ownerLogin } : {}),
      effects: ['create_directory', 'write_template_and_engineering', 'initialize_git', 'create_conventional_baseline',
        'create_repository','associate_origin','baseline_push','create_labels','create_board','configure_status','link_repository','configure_view','verify_board','register_local_project'] };
    return { planHash: scaffoldDigest(value), plan: value, prerequisites: prerequisites() };
  }
  async function revalidate(body: CreateScaffold) {
    if (!Value.Check(CreateScaffold, body) || scaffoldDigest(body.plan) !== body.planHash) throw new OperationError(400, 'SCAFFOLD_PLAN_INVALID', 'The authorized plan is invalid.');
    const current = await plan(body.plan.input);
    if (current.planHash !== body.planHash) throw new OperationError(409, 'SCAFFOLD_PLAN_CHANGED', 'The plan, account, template, destination or branch changed. Review a new plan.');
    return current;
  }
  async function execute(id: string, body: CreateScaffold): Promise<void> {
    try {
      const current = await revalidate(body);
      if (closing) throw new OperationError(409, 'CREATION_INTERRUPTED', 'Controller is closing.');
      const catalog = await loadScaffoldCatalog(resourcesDirectory); const template = catalog.templates.find(t => t.id === current.plan.input.templateId);
      if (!template || template.digest !== current.plan.templateDigest) throw new OperationError(409, 'SCAFFOLD_TEMPLATE_CHANGED', 'Scaffold resources changed.');
      const { files } = renderEngineering(template.id === 'engineering.v1' ? renderScaffoldReadme(template.files, current.plan.input) : template.files, await loadSetupTemplates(pluginsDirectory));
      if (files.length !== current.plan.files.length || files.some((file, index) => file.path !== current.plan.files[index]!.path || fileDigest(file.content) !== current.plan.files[index]!.sha256)) throw new OperationError(409, 'SCAFFOLD_TEMPLATE_CHANGED', 'Scaffold resources changed.');
      await workspaces.createLocalScaffold({ plan: current.plan, files, record: (step, state, sha) => {
        if (closing && state === 'running') throw new OperationError(409, 'CREATION_INTERRUPTED', 'Controller is closing.');
        storage.recordCreationStep(id,step,state,sha);
      } });
      await executeRemote(id,current.plan);
      await executeLabels(id,current.plan);
      await executeBoard(id,current.plan);
      storage.completeCreation(id);
    } catch (error) {
      const code = error instanceof OperationError || error instanceof ScaffoldWorkspaceError ? error.code : 'SCAFFOLD_CREATION_FAILED';
      try { storage.failCreation(id,code); } catch { logFailure('CREATION_DIAGNOSTIC_NOT_DURABLE'); }
      logFailure(code);
    }
  }
  async function currentAuthority(id: string,plan: ScaffoldPlan,context?: GitHubBeforeSendContext) {
    context?.assertActive();
    const observed = await account(context); const current = storage.getCreation(id).creation;
    if (closing || !['running','partial','failed'].includes(current.state) || current.planHash !== scaffoldDigest(plan) || storage.getGlobalConfiguration().etag !== plan.settingsETag ||
      observed.state !== 'complete' || observed.id !== plan.account.id || observed.login !== plan.account.login || observed.id !== storage.getSettings().account_id) throw new OperationError(409,'CREATION_AUTHORITY_CHANGED','The creation account, plan or continuity changed.');
    context?.assertActive();
    const catalog = await loadScaffoldCatalog(resourcesDirectory);
    context?.assertActive();
    if (!catalog.templates.some(t => t.id === plan.input.templateId && t.digest === plan.templateDigest)) throw new OperationError(409,'SCAFFOLD_TEMPLATE_CHANGED','Scaffold resources changed before the effect.');
  }
  async function executeRemote(id: string,plan: ScaffoldPlan) {
    const c = storage.getCreation(id).creation; const remote = plan.input.remote!;
    const common: EffectIdentity = { planHash: c.planHash,ownerId: remote.ownerId,repositoryOwner: plan.ownerLogin!,repositoryName: remote.name,visibility: remote.visibility };
    let repository: EffectView | undefined;
    for (const kind of ['create_repository','associate_origin','baseline_push'] as const) {
      await currentAuthority(id,plan);
      const identity: EffectIdentity = kind === 'create_repository' ? { ...common,marker: `Factory-Creation:${plan.installationId}:${id}:${c.planHash}` }
        : { ...common,repositoryId: repository!.receipt!.id,commitSha: c.baselineSha!,branchRef: c.baselineRef! };
      const effect = storage.recordEffectIntent({ origin: { creationId: id },kind,scopeKey: id,expectedIdentity: identity,
        authorization: { accountId: plan.account.id!,mode: plan.input.creationMode,sourceOperationId: c.operationId } });
      if (effect.state === 'confirmed') {
        if (kind === 'create_repository') repository = storage.getEffect(effect.operationId);
        continue;
      }
      if (effect.state !== 'not_started' || !storage.claimEffect(effect.operationId,effect.revision,c.operationId)) throw new OperationError(409,'CREATION_EFFECT_UNRESOLVED','Inspect the existing effect before continuing.');
      const claimed = storage.getEffect(effect.operationId);
      const authorize = async (context?: GitHubBeforeSendContext) => {
        context?.assertActive();
        await currentAuthority(id,plan,context);
        context?.assertActive();
        if (repository) {
          const confirmed = await github.reconcileScaffoldRepository!(repository,plan.account.id!);
          context?.assertActive();
          if (confirmed.state !== 'confirmed' || confirmed.receipt?.id !== repository.receipt?.id) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_CONFLICT','The confirmed remote identity changed.');
        }
        await currentAuthority(id,plan,context);
        context?.assertActive();
        storage.assertEffectAuthorized(effect.operationId,c.operationId);
      };
      if (kind !== 'create_repository') await authorize();
      const result = kind === 'create_repository' ? await github.createScaffoldRepository!(claimed,plan.account.id!,authorize)
        : await workspaces.executeScaffoldGit!(plan,claimed,plan.account.id!,authorize);
      storage.finishEffect(claimed.operationId,claimed.revision,result.state,result.receipt,result.reason);
      if (result.state !== 'confirmed') throw new OperationError(409,result.reason ?? 'CREATION_EFFECT_UNRESOLVED','The effect was not confirmed. Inspect the preserved creation.');
      if (kind === 'create_repository') repository = storage.getEffect(effect.operationId);
    }
    await currentAuthority(id,plan);
    const described = await github.describeScaffoldRepository?.(repository!,plan.account.id!,async (context) => {
      context?.assertActive();
      await currentAuthority(id,plan,context);
      context?.assertActive();
      const confirmed = await github.reconcileScaffoldRepository!(repository!,plan.account.id!);
      context?.assertActive();
      if (confirmed.state !== 'confirmed' || confirmed.receipt?.id !== repository!.receipt!.id) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_CONFLICT','The confirmed remote identity changed.');
      await currentAuthority(id,plan,context);
      context?.assertActive();
    });
    if (described && described.state !== 'confirmed') throw new OperationError(409,described.reason ?? 'CREATION_REMOTE_DESCRIPTION_UNCONFIRMED','The repository description could not be confirmed.');
  }
  /** Creates the triage and wayfinder labels the new repository lacks. Idempotent, so a reconciliation simply asks again. */
  async function executeLabels(id: string, plan: ScaffoldPlan): Promise<void> {
    const repository = storage.getCreation(id).effects.find(effect => effect.kind === 'create_repository' && effect.state === 'confirmed');
    if (!plan.account.id || !github.ensureScaffoldLabels || !github.reconcileScaffoldRepository) throw new OperationError(409,'CREATION_MODE_UNAVAILABLE','The authorized remote scaffold adapters are unavailable.');
    if (!repository?.receipt?.repositoryId) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_REQUIRED','Confirm the repository before creating its labels.');
    await currentAuthority(id,plan);
    const result = await github.ensureScaffoldLabels(repository,plan.account.id,setupLabels,async (context) => {
      context?.assertActive();
      await currentAuthority(id,plan,context);
      context?.assertActive();
      const observed = await github.reconcileScaffoldRepository!(repository,plan.account.id!);
      context?.assertActive();
      if (observed.state !== 'confirmed' || observed.receipt?.repositoryId !== repository.receipt?.repositoryId) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_CONFLICT','The confirmed repository identity changed.');
      await currentAuthority(id,plan,context);
      context?.assertActive();
    });
    if (result.state !== 'confirmed') throw new OperationError(409,result.reason ?? 'CREATION_LABELS_UNCONFIRMED','The repository labels could not be confirmed. Inspect the preserved creation.');
  }
  const boardKinds: readonly CreationBoardOperationKind[] = ['create_board','configure_status','link_repository','configure_view','verify_board'];
  async function executeBoard(id: string, plan: ScaffoldPlan): Promise<void> {
    if (!plan.account.id || !github.createBoardOperation || !github.reconcileBoardOperation) {
      throw new OperationError(409,'BOARD_CAPABILITY_UNAVAILABLE','GitHub Projects operations are unavailable in this host.');
    }
    const first = storage.getCreation(id); const repository = first.effects.find(effect => effect.kind === 'create_repository' && effect.state === 'confirmed');
    if (!repository?.receipt?.repositoryId) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_REQUIRED','Confirm the repository before configuring its board.');
    const boardName = plan.input.boardName;
    const authorization = { format_version: 1 as const, source_operation_id: first.creation.operationId, plan_hash: first.creation.planHash,
      account_id: plan.account.id, creation_id: id, actions: [...boardKinds] };
    let projectId = first.board_operations.find(item => item.kind === 'create_board')?.receipt?.project_id ?? null;
    let statusFieldId = first.board_operations.find(item => item.kind === 'configure_status')?.receipt?.status_field_id ?? null;
    let viewId = first.board_operations.find(item => item.kind === 'configure_view')?.receipt?.view_id ?? null;
    for (const kind of boardKinds) {
      const latest = storage.getCreation(id);
      const known = latest.board_operations.find(item => item.kind === kind);
      const expectedIdentity: CreationBoardOperation['expected_identity'] = { format_version: 1, owner_id: plan.input.remote.ownerId,
        board_name: boardName, marker: `Factory-Board:${plan.installationId}:${id}:${latest.creation.planHash}`,
        repository_id: repository.receipt.repositoryId, project_id: projectId, status_field_id: statusFieldId,
        expected_status_names: ['Backlog','Ready','In progress','In review','Done'], view_id: viewId, view_name: 'Kanban', view_layout: 'BOARD_LAYOUT' };
      let operation = known ?? storage.recordCreationBoardIntent({ creationId: id, operationId: crypto.randomUUID(), kind, scopeKey: 'board', authorization, expectedIdentity });
      if (operation.state === 'confirmed') {
        projectId = operation.receipt?.project_id ?? projectId; statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
        viewId = operation.receipt?.view_id ?? viewId; continue;
      }
      if (operation.state === 'unknown') {
        const reconciled = await github.reconcileBoardOperation(operation, plan.input.remote, repository.receipt.repositoryId, plan.account.id);
        if (reconciled.state !== 'confirmed' || !reconciled.receipt) throw new OperationError(409, reconciled.reason ?? 'BOARD_EFFECT_UNRESOLVED', 'A board effect is uncertain and must be reconciled before another mutation.');
        operation = storage.finishCreationBoardOperation(operation.operation_id, operation.revision, 'confirmed', reconciled.receipt, null);
        projectId = operation.receipt?.project_id ?? projectId; statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
        viewId = operation.receipt?.view_id ?? viewId; continue;
      }
      if (operation.state === 'failed_known') throw new OperationError(409, operation.reason ?? 'BOARD_EFFECT_FAILED', 'A board capability failed and needs operator correction.');
      const current = storage.getCreationBoardOperation(operation.operation_id);
      const claimed = storage.claimCreationBoardOperation(operation.operation_id, current.revision);
      if (!claimed) throw new OperationError(409, 'BOARD_OPERATION_UNRESOLVED', 'The board operation is already being handled.');
      operation = claimed;
      const authorize = async (context?: GitHubBeforeSendContext) => {
        context?.assertActive();
        await currentAuthority(id,plan,context);
        context?.assertActive();
        const observed = await github.reconcileScaffoldRepository!(repository,plan.account.id!);
        context?.assertActive();
        if (observed.state !== 'confirmed' || observed.receipt?.repositoryId !== repository.receipt?.repositoryId) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_CONFLICT','The confirmed repository identity changed.');
        await currentAuthority(id,plan,context);
        context?.assertActive();
      };
      let sent = false;
      const markSent = () => { if (!sent) { operation = storage.markCreationBoardOperationSent(operation.operation_id, operation.revision); sent = true; } };
      const result = await github.createBoardOperation(operation,plan.input.remote,repository.receipt.repositoryId,plan.account.id,authorize,markSent);
      operation = storage.finishCreationBoardOperation(operation.operation_id,operation.revision,result.state,result.receipt,result.reason);
      if (operation.state !== 'confirmed') throw new OperationError(409,operation.reason ?? 'BOARD_EFFECT_UNRESOLVED','A board effect was not confirmed. Inspect the preserved creation.');
      projectId = operation.receipt?.project_id ?? projectId; statusFieldId = operation.receipt?.status_field_id ?? statusFieldId;
      viewId = operation.receipt?.view_id ?? viewId;
    }
  }
  function schedule(job: () => Promise<void>) { const promise = Promise.resolve().then(job); jobs.add(promise); void promise.finally(() => jobs.delete(promise)); }
  return {
    async getOptions(): Promise<ScaffoldOptions> {
      const catalog = await loadScaffoldCatalog(resourcesDirectory); const configuration = storage.getGlobalConfiguration();
      const pending = prerequisites(); const projectsRoot = configuration.view.settings.projects_root;
      try { await loadSetupTemplates(pluginsDirectory); }
      catch { pending.push({ code: 'SETUP_TEMPLATES_UNAVAILABLE', message: 'Os modelos de setup do plugin mattpocock-skills não estão instalados.', recovery: 'Reinicie a Fábrica digitando fabrica no Terminal-âncora, que reinstala o plugin ausente.' }); }
      if (projectsRoot) {
        const folder = await projectsFolder.status();
        if (folder.diagnostic) pending.push(folder.diagnostic);
        else {
          try { await workspaces.inspectScaffoldDestination(projectsFolder.path, randomUUID()); }
          catch { pending.push({ code: 'PROJECTS_ROOT_UNAVAILABLE', message: 'A Pasta dos projetos está inacessível ou redirecionada.', recovery: 'Confira a pasta projetos ao lado do compose.yaml.' }); }
        }
      }
      const observed = await account();
      return { catalog: { id: catalog.id, version: catalog.version, digest: catalog.digest },
        templates: catalog.templates.map(t => ({ id: t.id, digest: t.digest, label: t.label, engineeringSummary: 'Tracker GitHub, regras de domínio e instruções copiados do plugin mattpocock-skills, com os rótulos de triagem e do wayfinder criados no repositório. Nenhuma skill será instalada.' })),
        projectsRoot, creationModes: [{ mode: 'remote_push', capability: {
          available: pending.length === 0 && observed.state === 'complete' && observed.id === configuration.view.settings.account_id &&
            Boolean(workspaces.executeScaffoldGit && github.scaffoldRemoteCapability?.(undefined,observed.id!,true).available && github.scaffoldBoardCapability),
          reason_code: 'CREATION_TARGET_NOT_AUTHORIZED', reason: 'A criação completa do projeto exige autorização para criar o repositório, publicar o commit inicial e criar o quadro Kanban.',
          recovery: 'Configure a autorização do host para o proprietário, nome e visibilidade escolhidos, incluindo o push inicial.'
        } }],
        account: observed, prerequisites: pending, eventCursor: configuration.view.event_cursor };
    },
    plan,
    async create(body: CreateScaffold, operationId: string) {
      const command = { operationId, body }; const recovered = storage.recoverCreation(command); if (recovered) return recovered;
      if (closing) throw new OperationError(503, 'CONTROLLER_CLOSING', 'The controller is closing.');
      try { await revalidate(body); }
      catch (error) { const concurrent = storage.recoverCreation(command); if (concurrent) return concurrent; throw error; }
      if (jobs.size >= 8) throw new OperationError(503, 'CREATION_CAPACITY_EXCEEDED', 'Wait for the current local creations to finish.');
      if (!workspaces.scaffoldCapability().available) throw new OperationError(409, 'CONTEXT_UNAVAILABLE', 'An authorized Git host context is required for creation.');
      const accepted = storage.acceptCreation(command);
      if (accepted.created) {
        const job = Promise.resolve().then(() => execute(accepted.operation.resource.id,body));
        jobs.add(job); void job.finally(() => jobs.delete(job));
      }
      return accepted.operation;
    },
    getCreation: (id: string) => storage.getCreation(id),
    async reconcile(id: string,operationId: string,expectedRevision: string | undefined) {
      if (closing || jobs.size >= 8) throw new OperationError(503,'CREATION_CAPACITY_EXCEEDED','Wait for current creations to finish.');
      const accepted = storage.acceptCreationReconciliation({ creationId: id,operationId,expectedRevision });
      if (accepted.created) schedule(async () => {
        let diagnostic: string | null = null;
        try {
          const view = storage.getCreation(id); const observed = await account();
          if (observed.state !== 'complete' || observed.id !== view.creation.plan.account.id) throw new OperationError(409,'SCAFFOLD_ACCOUNT_CHANGED','The observed account differs from this creation.');
          for (const effect of view.effects) {
            if (!['running','unknown'].includes(effect.state)) continue;
            const repository = storage.getCreation(id).effects.find(e => e.kind === 'create_repository' && e.state === 'confirmed');
            if (effect.kind !== 'create_repository') {
              if (!repository) throw new OperationError(409,'REMOTE_IDENTITY_REQUIRED','Confirm the created repository before observing its Git effects.');
              const confirmed = await github.reconcileScaffoldRepository!(repository,observed.id!);
              if (confirmed.state !== 'confirmed' || confirmed.receipt?.id !== repository.receipt?.id) throw new OperationError(409,'CREATION_REMOTE_IDENTITY_CONFLICT','The remote repository changed.');
            }
            const result = effect.kind === 'create_repository' ? await github.reconcileScaffoldRepository!(effect,observed.id!) : await workspaces.reconcileScaffoldGit!(view.creation.plan,effect);
            if (result.state === 'confirmed') storage.finishEffect(effect.operationId,effect.revision,'confirmed',result.receipt,null);
            else diagnostic = result.reason ?? 'CREATION_EFFECT_UNRESOLVED';
          }
          let current = storage.getCreation(id);
          const repository = current.effects.find(e => e.kind === 'create_repository' && e.state === 'confirmed');
          if (repository && github.describeScaffoldRepository) {
            const described = await github.describeScaffoldRepository(repository,observed.id!,async (context) => {
              const account = await github.getIdentity();
              context?.assertActive();
              if (closing || account.state !== 'complete' || account.data?.id !== observed.id || storage.getSettings().account_id !== observed.id) throw new OperationError(409,'CREATION_AUTHORITY_CHANGED','The creation account changed.');
              context?.assertActive();
            });
            if (described.state !== 'confirmed') throw new OperationError(409,described.reason ?? 'CREATION_REMOTE_DESCRIPTION_UNCONFIRMED','The repository description could not be confirmed.');
          }
          current = storage.getCreation(id);
          const required = ['create_repository','associate_origin','baseline_push'] as const;
          const unresolvedRemoteEffects = current.effects.some(effect => ['running','unknown','failed_known'].includes(effect.state));
          if (!unresolvedRemoteEffects) await executeRemote(id,current.creation.plan);
          current = storage.getCreation(id);
          const remoteEffectsConfirmed = required.every(kind => current.effects.some(effect => effect.kind === kind && effect.state === 'confirmed'));
          if (remoteEffectsConfirmed) { await executeLabels(id,current.creation.plan); await executeBoard(id,current.creation.plan); }
          else diagnostic ??= 'CREATION_REMOTE_EFFECTS_PENDING';
          current = storage.getCreation(id);
          const boardComplete = current.board_operations.length === boardKinds.length && boardKinds.every(kind => current.board_operations.some(item => item.kind === kind && item.state === 'confirmed'));
          if (current.creation.state !== 'completed' && current.confirmedEffects.filter(s => s.step !== 'registration').length === 4 &&
              required.every(kind => current.effects.some(effect => effect.kind === kind && effect.state === 'confirmed')) && boardComplete) storage.completeCreation(id);
          if (storage.getCreation(id).creation.state !== 'completed') diagnostic ??= 'CREATION_INCOMPLETE';
        } catch (e) { diagnostic = e instanceof OperationError || e instanceof ScaffoldWorkspaceError ? e.code : 'CREATION_RECONCILIATION_FAILED'; logFailure(diagnostic); }
        try { storage.finishCreationReconciliation(operationId,diagnostic); } catch { logFailure('CREATION_DIAGNOSTIC_NOT_DURABLE'); }
      });
      return accepted.operation;
    },
    async drain() { while (jobs.size) await Promise.all([...jobs]); },
    async close() { closing = true; await Promise.all([...jobs]); },
  };
}
export type Scaffold = ReturnType<typeof createScaffold>;
