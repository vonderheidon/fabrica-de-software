import { DeletionSummary } from './deletion-summary.js';
import { Kind, Type, TypeRegistry, type Static } from '@sinclair/typebox';
import { ArtifactPolicy, DeliveryMode, FactorySettings, OperationId, OperationReceipt, OperationWarning, Page, TimeDefaults } from './base.js';
import { GitHubDiagnostic, GitHubProject, GitHubProjectOwner, StatusField } from './github.js';
import { AccountBinding } from './github-setup.js';
import { OriginSource, ProjectStorageView } from './workspaces.js';

const closed = { additionalProperties: false } as const;
const text = (maxLength = 2048) => Type.String({ minLength: 1, maxLength, pattern: '.*\\S.*' });
const nullable = (maxLength = 256) => Type.Union([text(maxLength), Type.Null()]);
const revision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const V3StatusMapping = [
  { key: 'backlog', name: 'Backlog' },
  { key: 'ready', name: 'Ready' },
  { key: 'in_progress', name: 'In progress' },
  { key: 'in_review', name: 'In review' },
  { key: 'delivered', name: 'Done' },
] as const;
/** Papel do perfil: Implementador e Revisor no ciclo de uma tentativa, Guia fora dela. */
export const ProfileType = Type.Union([Type.Literal('implementer'), Type.Literal('reviewer'), Type.Literal('guide')]);
export type ProfileType = Static<typeof ProfileType>;
/** Versioned value used by existing snapshots and the private executor protocol. */
export const ExecutionProfileValue = Type.Object({
  id: Type.Optional(OperationId), name: text(256), executor: Type.Literal('maestri-omp'),
  provider: text(256), model: text(256), effort: nullable(128), guidance: Type.String({ maxLength: 8192 }),
}, closed);
export type ExecutionProfileValue = Static<typeof ExecutionProfileValue>;
export const ComposedExecutionProfileValue = Type.Object({ ...ExecutionProfileValue.properties,
  composition_version: Type.Union([revision, Type.Null()]),
}, closed);
export type ComposedExecutionProfileValue = Static<typeof ComposedExecutionProfileValue>;
export const ExecutionProfile = Type.Object({
  name: text(256), profile_type: ProfileType, executor: Type.Literal('maestri-omp'),
  provider: text(256), model: text(256), effort: nullable(128), guidance: Type.String({ maxLength: 8192 }),
}, closed);
export type ExecutionProfile = Static<typeof ExecutionProfile>;
const profileFields = {
  name: ExecutionProfile.properties.name,
  profile_type: ProfileType,
  executor: ExecutionProfile.properties.executor,
  provider: ExecutionProfile.properties.provider,
  model: ExecutionProfile.properties.model,
  effort: ExecutionProfile.properties.effort,
  guidance: ExecutionProfile.properties.guidance,
};
export const ProfileCreate = Type.Object({
  name: profileFields.name, profile_type: ProfileType, executor: profileFields.executor,
  provider: profileFields.provider, model: profileFields.model, effort: profileFields.effort,
  guidance: Type.Optional(profileFields.guidance),
}, closed);
export type ProfileCreate = Static<typeof ProfileCreate>;
export const ProfilePatch = Type.Partial(Type.Object({
  name: profileFields.name, profile_type: ProfileType, provider: profileFields.provider,
  model: profileFields.model, effort: profileFields.effort, guidance: profileFields.guidance,
}, closed));
export type ProfilePatch = Static<typeof ProfilePatch>;
export const ProfileChanges = Type.Array(Type.Union([
  Type.Object({ action: Type.Literal('create'), profile: ProfileCreate }, closed),
  Type.Object({ action: Type.Literal('update'), id: OperationId, changes: ProfilePatch }, closed),
  Type.Object({ action: Type.Literal('delete'), id: OperationId }, closed),
]), { maxItems: 100 });
export type ProfileChanges = Static<typeof ProfileChanges>;
export const StoredExecutionProfile = Type.Object({ ...ExecutionProfile.properties, id: OperationId, revision, created_at_ms: timestamp,
  updated_at_ms: timestamp, composition_version: Type.Union([revision, Type.Null()]) }, closed);
export type StoredExecutionProfile = Static<typeof StoredExecutionProfile>;
export const StoredExecutionProfileValue = Type.Object({ ...ExecutionProfileValue.properties, id: OperationId, revision, created_at_ms: timestamp,
  updated_at_ms: timestamp, composition_version: Type.Optional(Type.Union([revision, Type.Null()])) }, closed);
export type StoredExecutionProfileValue = Static<typeof StoredExecutionProfileValue>;
export const ProfileCounts = Type.Object({
  all: Type.Integer({ minimum: 0, maximum: 100 }),
  implementer: Type.Integer({ minimum: 0, maximum: 100 }),
  reviewer: Type.Integer({ minimum: 0, maximum: 100 }),
  guide: Type.Integer({ minimum: 0, maximum: 100 }),
}, closed);
export type ProfileCounts = Static<typeof ProfileCounts>;
export const Prerequisite = Type.Object({ code: text(128), message: text(), recovery: text() }, closed);
export type Prerequisite = Static<typeof Prerequisite>;
export const OnboardingStep = Type.Union([Type.Literal('github'), Type.Literal('projects_root'), Type.Literal('profiles')]);
export type OnboardingStep = Static<typeof OnboardingStep>;
export const OnboardingView = Type.Object({
  suppressed: Type.Boolean(),
  completed_at_ms: Type.Union([timestamp, Type.Null()]),
  first_incomplete_step: Type.Union([OnboardingStep, Type.Null()]),
  prerequisites: Type.Array(Prerequisite, { maxItems: 5 }),
}, closed);
export type OnboardingView = Static<typeof OnboardingView>;
export const OnboardingChanges = Type.Object({
  suppressed: Type.Optional(Type.Boolean()),
  complete: Type.Optional(Type.Literal(true)),
}, { ...closed, minProperties: 1 });
export type OnboardingChanges = Static<typeof OnboardingChanges>;
/** A Pasta dos projetos is fixed in the container; the host path comes from the compose and is only displayed and copied. */
export const ProjectsFolderState = Type.Union((['ready', 'not_mounted', 'not_writable'] as const).map(value => Type.Literal(value)));
export type ProjectsFolderState = Static<typeof ProjectsFolderState>;
export const ProjectsFolderStatus = Type.Object({
  container_path: text(4096), host_path: nullable(4096), state: ProjectsFolderState,
  /** Null exactly when the state is `ready`. */
  diagnostic: Type.Union([Prerequisite, Type.Null()]),
}, closed);
export type ProjectsFolderStatus = Static<typeof ProjectsFolderStatus>;
export const ProjectsFolderEntry = Type.Object({
  name: text(255), container_path: text(4096), host_path: nullable(4096),
  /** Name of the project this folder is already the origin of; absent when it is free to register. */
  registered_as: Type.Optional(text(256)),
}, closed);
export type ProjectsFolderEntry = Static<typeof ProjectsFolderEntry>;
/** Direct subfolders of the Pasta dos projetos that are Git checkouts: the candidates of the registration. */
export const ProjectsFolderView = Type.Object({ ...ProjectsFolderStatus.properties, projects: Type.Array(ProjectsFolderEntry, { maxItems: 1000 }) }, closed);
export type ProjectsFolderView = Static<typeof ProjectsFolderView>;
/** Observed by the controller when the project is read: where it lives and whether its folder still exists. */
export const ProjectFolder = Type.Object({
  container_path: text(32768), host_path: nullable(32768), available: Type.Boolean(),
  pending_push: Type.Optional(Type.Boolean()),
}, closed);
export type ProjectFolder = Static<typeof ProjectFolder>;
export const GlobalConfiguration = Type.Object({
  ...Type.Pick(FactorySettings, ['projects_root', 'automation_enabled', 'time_defaults', 'artifact_policy']).properties,
  profiles: Type.Array(StoredExecutionProfile, { maxItems: 100 }),
}, closed);
export type GlobalConfiguration = Static<typeof GlobalConfiguration>;
// Nested edit objects preserve omitted fields too; arrays are explicit replacements.
export const GlobalChanges = Type.Partial(Type.Object({
  projects_root: nullable(4096), automation_enabled: Type.Boolean(),
  time_defaults: Type.Partial(TimeDefaults), artifact_policy: Type.Partial(ArtifactPolicy),
}, closed));
export type GlobalChanges = Static<typeof GlobalChanges>;
export const SettingsUpdate = Type.Object({
  changes: GlobalChanges,
  onboarding_changes: Type.Optional(OnboardingChanges),
  profile_changes: Type.Optional(ProfileChanges),
  account_binding: Type.Optional(AccountBinding),
}, closed);
export type SettingsUpdate = Static<typeof SettingsUpdate>;
/** Read-only observation of one fixed tool: its real version, or why it is unavailable. */
export const ToolStatus = Type.Object({
  state: Type.Union(['observed', 'unavailable'].map((value) => Type.Literal(value))),
  version: Type.Union([Type.Null(), text(256)]), diagnostic: Type.Union([Type.Null(), text(128)]),
}, closed);
export type ToolStatus = Static<typeof ToolStatus>;
/** Result of the check of the skills the roles call by name (ADR-0003): the names that are missing and how to fix them. */
export const RequiredSkills = Type.Object({
  state: Type.Union(['complete', 'missing'].map((value) => Type.Literal(value))),
  list_version: revision, missing: Type.Array(text(128), { maxItems: 64 }), recovery: Type.Union([Type.Null(), text(1024)]),
}, closed);
export type RequiredSkills = Static<typeof RequiredSkills>;
export const ToolOptions = Type.Object({
  tools: Type.Object({ git: ToolStatus, gh: ToolStatus, omp: ToolStatus, maestri: ToolStatus }, closed),
  maestri_connection: Type.Object({ state: Type.Union(['connected', 'unavailable', 'not_checked'].map((value) => Type.Literal(value))), diagnostic: Type.Union([Type.Null(), text(128)]) }, closed),
  skills: RequiredSkills,
  observed_at_ms: timestamp,
}, closed);
export type ToolOptions = Static<typeof ToolOptions>;
export const StatusOptionIds = Type.Object({
  backlog: text(256), ready: text(256), in_progress: text(256), in_review: text(256), delivered: text(256),
}, closed);
const ProjectMappingShape = Type.Object({ id: text(256), owner_id: text(256), status_field_id: text(256), status_option_ids: StatusOptionIds }, closed);
const ProjectMappingDistinctKind = 'ProjectMappingDistinctOptionIds';
TypeRegistry.Set(ProjectMappingDistinctKind, (_schema, value) => {
  if (typeof value !== 'object' || value === null || !('status_option_ids' in value)) return false;
  const options = value.status_option_ids;
  if (typeof options !== 'object' || options === null || !('backlog' in options) || !('ready' in options) ||
      !('in_progress' in options) || !('in_review' in options) || !('delivered' in options)) return false;
  const ids = [options.backlog, options.ready, options.in_progress, options.in_review, options.delivered];
  if (!ids.every(id => typeof id === 'string')) return false;
  return new Set(ids).size === 5;
});
const ProjectMappingDistinctConstraint = Type.Unsafe({ [Kind]: ProjectMappingDistinctKind, type: 'object' });
export const ProjectMapping = Type.Intersect([ProjectMappingShape, ProjectMappingDistinctConstraint]);
export type ProjectMapping = Static<typeof ProjectMapping>;
export const QueueOrder = Type.Object({ use_board_position: Type.Boolean() }, closed);
export const ProjectConfiguration = Type.Object({
  source: Type.Object({ ...OriginSource.properties, repository_id: Type.Optional(text(256)), repository_url: Type.Optional(text(4096)) }, closed),
  base_branch: text(1024),
  /** Default Branch de entrega: `existing` = branch em checkout, `new` = branch nova. Names are chosen per attempt, never stored here. */
  delivery_branch: Type.Optional(Type.Union([Type.Null(), Type.Object({ kind: Type.Union([Type.Literal('new'), Type.Literal('existing')]) }, closed)])),
  github_project: Type.Union([ProjectMapping, Type.Null()]),
  implementer_profile_id: Type.Union([OperationId, Type.Null()]), reviewer_profile_id: Type.Union([OperationId, Type.Null()]),
  correction_limit: Type.Integer({ minimum: 0, maximum: 5 }),
  default_delivery_mode: DeliveryMode, automation_enabled: Type.Boolean(), queue_order: QueueOrder,
  guidance: Type.String({ maxLength: 8192 }),
  /** Limpeza do ambiente by default after a successful Commit or PR delivery; off when absent. */
  cleanup_workspace: Type.Optional(Type.Boolean()),
}, closed);
export type ProjectConfiguration = Static<typeof ProjectConfiguration>;
export const ProjectChanges = Type.Partial(Type.Object({
  ...ProjectConfiguration.properties, github_project: Type.Union([ProjectMapping, Type.Null()]),
  source: OriginSource, queue_order: Type.Partial(QueueOrder),
}, closed));
export type ProjectChanges = Static<typeof ProjectChanges>;
export const ConfigurationUpdate = Type.Object({ project_changes: ProjectChanges, global_changes: Type.Optional(GlobalChanges), profile_changes: Type.Optional(ProfileChanges) }, closed);
export type ConfigurationUpdate = Static<typeof ConfigurationUpdate>;
export const ProjectRevision = Type.Object({ ...ProjectConfiguration.properties, id: OperationId, project_id: OperationId, revision, created_at_ms: timestamp }, closed);
export type ProjectRevision = Static<typeof ProjectRevision>;
export const CatalogModel = Type.Object({
  provider: text(256), provider_name: text(256), model: text(256), model_name: text(512),
  efforts: Type.Array(text(128), { maxItems: 64 }),
}, closed);
export type CatalogModel = Static<typeof CatalogModel>;
export const ExecutionCatalog = Type.Union([
  Type.Object({
    state: Type.Literal('loaded'), executor: Type.Literal('maestri-omp'), executor_version: text(128),
    observed_at_ms: timestamp, models: Type.Array(CatalogModel, { minItems: 1, maxItems: 10_000 }),
  }, closed),
  Type.Object({
    state: Type.Literal('unavailable'), observed_at_ms: timestamp,
    diagnostics: Type.Array(Prerequisite, { minItems: 1, maxItems: 10 }),
  }, closed),
]);
export type ExecutionCatalog = Static<typeof ExecutionCatalog>;
const deletion = Type.Union([DeletionSummary, Type.Null()]);
export const ProjectSummary = Type.Object({
  deletion,
  id: OperationId, name: text(256), account_id: nullable(), source: ProjectConfiguration.properties.source,
  base_branch: text(1024), revision, current_revision_id: OperationId,
  prerequisites: Type.Array(Prerequisite, { maxItems: 100 }),
  folder: Type.Optional(ProjectFolder),
  /** Only in the catalogue: whether the project's Quadro has issues ("Iniciar projeto" shows while it has none); null when GitHub could not be read. */
  has_issues: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  /** Only in the catalogue: whether Configurar fluxo still has local work (a setup file missing on the base branch, or no GitHub Project mapped); read from the Pasta do projeto, never from GitHub. null when it cannot be told. */
  flow_setup_pending: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
}, closed);
export type ProjectSummary = Static<typeof ProjectSummary>;
export const ProjectParams = Type.Object({ projectId: OperationId }, closed);
export const CatalogQuery = Type.Object({ search: Type.Optional(Type.String({ maxLength: 256 })), cursor: Type.Optional(text(512)), limit: Type.Optional(Type.String({ pattern: '^(?:[1-9]|[1-9][0-9]|100)$' })) }, closed);
export type CatalogQuery = Static<typeof CatalogQuery>;
export const ProjectPage = Page(ProjectSummary);
export type ProjectPage = Static<typeof ProjectPage>;
export const ProjectRegistration = Type.Object({ name: text(256), source: OriginSource, base_branch: text(1024) }, closed);
export type ProjectRegistration = Static<typeof ProjectRegistration>;
const cursor = Type.String({ pattern: '^[0-9]+$', maxLength: 20 });
export const ProjectDetail = Type.Object({ deletion, project: ProjectSummary, prerequisites: Type.Array(Prerequisite), event_cursor: cursor }, closed);
export type ProjectDetail = Static<typeof ProjectDetail>;
export const ProjectRegistered = Type.Object({ ...ProjectDetail.properties, operation_id: OperationId }, closed);
export type ProjectRegistered = Static<typeof ProjectRegistered>;
export const SettingsView = Type.Object({
  settings: FactorySettings,
  profiles: Type.Array(StoredExecutionProfile, { maxItems: 100 }),
  profile_counts: ProfileCounts,
  onboarding: OnboardingView,
  projects_folder: ProjectsFolderStatus,
  event_cursor: cursor,
}, closed);
export type SettingsView = Static<typeof SettingsView>;
export const SettingsSaved = Type.Object({
  ...SettingsView.properties, operation_id: OperationId, receipt: OperationReceipt,
  warnings: Type.Optional(Type.Array(OperationWarning, { maxItems: 10 })),
}, closed);
export type SettingsSaved = Static<typeof SettingsSaved>;
export const ConfigurationView = Type.Object({ deletion, configuration_lock: Type.Optional(Type.Union([Type.Object({ attempt_id: Type.String() }, closed), Type.Null()])), configuration: ProjectRevision, storage: ProjectStorageView, ...SettingsView.properties, prerequisites: Type.Array(Prerequisite), folder: Type.Optional(ProjectFolder) }, closed);
export type ConfigurationView = Static<typeof ConfigurationView>;
export const ConfigurationSaved = Type.Object({ ...ConfigurationView.properties, operation_id: OperationId, receipt: OperationReceipt }, closed);
export type ConfigurationSaved = Static<typeof ConfigurationSaved>;
export const ConfigurationOptionsQuery = Type.Object({
  owner_id: Type.Optional(text(256)), owner_kind: Type.Optional(GitHubProjectOwner.properties.kind),
  github_project_id: Type.Optional(text(256)), status_field_id: Type.Optional(text(256)),
  cursor: Type.Optional(text(512)), limit: CatalogQuery.properties.limit,
}, closed);
export type ConfigurationOptionsQuery = Static<typeof ConfigurationOptionsQuery>;
export const ConfigurationOptions = Type.Object({
  projects: Page(GitHubProject), status_fields: Type.Array(StatusField),
  status_options: Type.Array(Type.Object({ id: text(256), name: text(1024) }, closed)),
  profiles: Type.Array(StoredExecutionProfile, { maxItems: 100 }),
  completeness: Type.Union([Type.Literal('complete'), Type.Literal('partial'), Type.Literal('unavailable')]),
  diagnostics: Type.Array(GitHubDiagnostic), retry_at_ms: Type.Union([timestamp, Type.Null()]),
}, closed);
export type ConfigurationOptions = Static<typeof ConfigurationOptions>;
