import { existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { claimNotification, recordNotificationReceipt, interruptNotificationDispatches, type NotificationCommand } from './notifications.js';
export { notificationETag } from './notifications.js';
import type { ClaimNotification, RecordNotificationReceipt, NotificationClaim, NotificationReceipt } from '#contracts';
import { beginIntegration, integrationTarget, type IntegrationPlan } from './integration.js';
import { assertDeliveryTarget, findDeliveryTarget, readDeliveryTarget, sealDeliveryTarget, type DeliveryTargetPlan } from './delivery-targets.js';
export type { DeliveryTargetPlan } from './delivery-targets.js';
import { acceptCreation, acceptCreationReconciliation, finishCreationReconciliation, completeCreation, failCreation, interruptCreations, readCreation, recordCreationStep, recoverCreation, type CreationCommand, type ReconcileCreationCommand } from './creations.js';
import { claimCreationBoardOperation, finishCreationBoardOperation, getCreationBoardOperation, markCreationBoardOperationSent, recordCreationBoardIntent, type BoardOperationIntent } from './creation-board.js';
import { claimImportBoardOperation, finishImportBoardOperation, listImportBoardOperations, markImportBoardOperationSent, recordImportBoardIntent, type ImportBoardOperationIntent } from './import-board.js';
import { claimFlowBoardOperation, finishFlowBoardOperation, listFlowBoardOperations, markFlowBoardOperationSent, recordFlowBoardIntent, type FlowBoardOperationIntent } from './flow-board.js';
import type { CreationBoardOperation, CreationStep } from '#contracts';
;
import {
  acceptProjectImport, advanceProjectImport, applyProjectGitHubMapping, completeProjectImport, completeProjectImportSetup, failProjectImport,
  readProjectImport, readProjectImportWork, recordProjectImportSetupBoard, recordProjectImportSetupFiles,
  recordProjectImportSetupLabels, recoverProjectImport, registerProjectImport, resumableProjectImports, selectProjectImportBoard,
  type ProjectImportAcceptance, type ProjectImportAdvance, type ProjectImportBoardSelectionAcceptance, type ProjectImportBoardSelectionCommand,
  type ProjectImportBoardUpdate, type ProjectImportCleanup, type ProjectImportCommand, type ProjectImportCompletion,
  type ProjectImportPlan, type ProjectImportWork,
} from './project-imports.js';
import type { FlowSetupRequest, OperationReceipt, ProjectConfiguration, ProjectImportView } from '#contracts';
export type {
  ProjectImportAdvance, ProjectImportBoardSelectionAcceptance, ProjectImportBoardSelectionCommand,
  ProjectImportBoardUpdate, ProjectImportCleanup, ProjectImportWork,
} from './project-imports.js';
import { readAttemptPage, readAttemptDetail, readDeliveryDetail } from './queries.js';
import type { AttemptListQuery, AttemptDetailQuery, DeliveryDetailQuery } from '#contracts';
import { recordEffectIntent, readEffect, claimEffect, finishEffect, assertEffectAuthorized, type EffectIntent } from './effects.js';
import { acceptPublication, recoverPublication, finishPublicationRequest, publicationSnapshot, recordAuthority, finalizeICR, publicationSummary, effectsFor, assertPublicationEligible, type PublicationCommand, type AuthorityObservation } from './publication.js';
;
export type { PublicationCommand, AuthorityObservation } from './publication.js';
import { readQuestion, recordAnswer, recoverAnswer, type AnswerCommand } from './questions.js';
import { expireLimits, readMeasurements } from './measurements.js';
import type { Question, AttemptMeasurements } from '#contracts';
export type { AnswerCommand } from './questions.js';
import { readAttemptBlock } from './progress.js';
import { pendingDisputes } from './disputes.js';
import { acceptAttemptDecision, recoverAttemptDecision, type AttemptDecisionCommand } from './decisions.js';
import { beginReview, readReview, readRounds, recordReviewIntegrity, recordReviewWorkspace, beginCorrection, openFindings, type CorrectionPlan } from './reviews.js';
import { ProducerResult, type RoundHistory, type Review, type Finding } from '#contracts';
import { Value } from '@sinclair/typebox/value';
;
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { CatalogQuery, ConfigurationView, EventPage, EventQuery, FactorySettings, ProjectDetail, ProjectPage, SettingsView } from '#contracts';
import { StorageError } from './errors.js';
import { assertDatabaseSnapshotUnchanged, assertNoOrphanedDatabaseSidecars, captureDatabaseSnapshot, inspectExistingDatabase, type DatabaseSnapshot } from './database-inspection.js';
import { initializeSchema, inspectHistory, loadSchemaRecognitionResources, upgradeRecognizedSchema, type DatabaseRecognition } from './migrations.js';
import { captureLocalHost, readLinkedGitHubAccount, readSettings, seedSettings } from './settings.js';
import { hasUncertainAccountCleanup, OperationError, readOperation, readCompletedProjectDeletion, saveTimeDefaults, settingsETag, type SaveTimeDefaults, type StoredOperation } from './operations.js';
import { attemptEvent, createAttempt, interruptAttempts, readAttempt, readAttemptProjectId, readAttemptSource, readAttemptWorkspaceBinding, readAttemptWorkspaceReference, readCapture, readWorkspaceCleanup, recordImplementationBlocked, recordDispatchFailure, recordWorkspace, recordWorkspaceCleanup, recordWorkspaceSnapshot, recoverAttempt, workspaceCleanupCandidates, type AttemptCommand, type CreateAttempt } from './attempts.js';
import { terminalRecoveryCandidates, reconcileTerminalAvailability, type TerminalRecoveryCandidate } from './terminal-recovery.js';
import { createExecutionPersistence } from './execution.js';
import { acceptRecovery, recoverRecovery, finishRecovery, readResources, readOwnedPassage, resourceSnapshot, validatePreviousAttempt, type RecoveryCommand, type ResourceSnapshot } from './recovery.js';
export type { RecoveryCommand, ResourceSnapshot } from './recovery.js';
import { beginCapture, deliveryView, finishCapture, recoverCaptureRetry, retryCapture, roundBaseSha, type CaptureClaim, type RetryCaptureCommand } from './deliveries.js';
import type { CapturedContent } from '../workspaces/index.js';
import type { DeliveryView, PassageBinding } from '#contracts';
export type { CaptureClaim, RetryCaptureCommand } from './deliveries.js';
import type { ExecutionPersistence } from '../execution/index.js';
import type { AttemptCapture, AttemptStatus, AttemptWorkspaceBinding, AttemptWorkspaceSnapshot } from '#contracts';
import { readEvents } from './events.js';
import { readOperationSummary } from './operation-summary.js';
import { acceptDiagnostic, recoverDiagnostic, finishDiagnostic, readContextDiagnostics, diagnosticContext, interruptDiagnostics, type DiagnosticCommand } from './diagnostics.js';
import type { DiagnosticContext, ContextDiagnostic, OperationSummaryQuery } from '#contracts';
export type { DiagnosticCommand } from './diagnostics.js';
import { readPreparation, recoverPreparationCommand, savePreparation, type PreparationCommand, type SavePreparation, type StoredPreparation } from './preparations.js';
import { configurationETag, digest, guarded, readConfiguration, readProject, readProjects, readSettingsView } from './configuration-reads.js';
import { recoverConfigurationCommand, registerProject, saveConfiguration, saveSettings, type ConfigurationCommand, type RegisterProject, type SaveConfiguration, type SaveSettings } from './configuration-writes.js';
import { closeQueueCycle, latestIssueAttempt, latestProjectIssueAttempt, openQueueCycle, readQueueCycle, recordQueueObservations, type QueueCycle, type QueueCycleObservation } from './queue-cycles.js';
import { recordBoardUpdate } from './board-events.js';
import { savePipelineChange, type PipelineChange } from './pipeline-switch.js';
import { assertFlowSetupCommandRegistered, assertIssueCommandRegistered, finishFlowSetupCommand, finishIssueCommand, isIssueCommandRegistered, registerFlowSetupCommand, registerIssueCommand, type FlowSetupOutcome, type IssueCommand, type IssueCommandKind, type IssueCommandResult, type IssueCommandState, type OperatorCommandKind } from './issue-commands.js';
export { derivedOperationId, type FlowSetupOutcome, type IssueCommand, type IssueCommandTarget, type IssueCommandKind, type IssueCommandResult, type IssueCommandState, type OperatorCommandKind } from './issue-commands.js';
import { changeIssueSettings, listAdjustedIssues, readIssueHistory, readIssueSettings, readProfileStates, type IssueHistory, type IssueSettingsCommand, type ProfileState, type StoredIssueSettings } from './issue-settings.js';
export type { IssueHistory, IssueSettingsCommand, ProfileState, StoredIssueSettings } from './issue-settings.js';
import { createProjectDeletionPersistence, type FinalizeProjectDeletion } from './project-deletions.js';
import { createDeletionWorkerPersistence } from './project-deletion-worker.js';
;
import type { ProjectDeletionInventory } from './project-deletion-inventory.js';
import { readProjectDeletionPaths } from './project-deletion-paths.js';
import { createProjectStorageLocations } from './project-storage-locations.js';
import { createRetainedHistoryMigrations, type RetainedHistoryMigrationCandidate, type RetainedHistoryMigrationInput } from './retained-history-migrations.js';
import { acceptStorageTransition, advanceStorageTransition, claimStorageTransition, completeStorageTransition, interruptStorageTransitions,
  readStorageTransition, storageTransitionView, assertStorageTransitionQuiescent, type AcceptStorageTransition, type StorageTransition } from './project-storage-transitions.js';
import type { ProjectStorageObjectIdentity, ProjectStorageRootObservation } from '#contracts';
import { acceptProjectDeletion, recoverProjectDeletion, readProjectDeletion, type AcceptProjectDeletion, type ProjectDeletionCommand } from './project-deletion-acceptance.js';
export type {  ProjectDeletionCommand } from './project-deletion-acceptance.js';
;
;

export { StorageError } from './errors.js';
export { OperationError,  type StoredOperation } from './operations.js';
export { acquireControllerLock } from './controller-lock.js';
export { AttemptConflict, type AttemptCommand,  } from './attempts.js';
export type { PreparationCommand,   } from './preparations.js';
export type { ConfigurationCommand,    } from './configuration-writes.js';
;

interface Editable<T> { view: T; etag: string }

interface StorageDiagnostics {
  readonly foreignKeys: 1;
  readonly journalMode: 'wal';
  readonly synchronous: 2;
  readonly busyTimeoutMs: number;
  readonly schemaVersion: number;
}

export interface Storage {
  terminalRecoveryCandidates(): TerminalRecoveryCandidate[];
  reconcileTerminalAvailability(candidate: TerminalRecoveryCandidate, observation: 'stopped' | 'missing'): void;
  readonly controllerInstanceId: string;
  claimNotification(command: NotificationCommand<ClaimNotification>): NotificationClaim;
  recordNotificationReceipt(command: NotificationCommand<RecordNotificationReceipt>): NotificationReceipt;
  sealDeliveryTarget(plan: DeliveryTargetPlan): ReturnType<typeof sealDeliveryTarget>;
  getDeliveryTarget(operationId: string): ReturnType<typeof readDeliveryTarget>;
  assertDeliveryTarget(operationId: string): ReturnType<typeof assertDeliveryTarget>;
  findDeliveryTarget(attemptId: string,deliveryId: string): ReturnType<typeof findDeliveryTarget>;
  deletionWorker: ReturnType<typeof createDeletionWorkerPersistence>;
  acceptProjectDeletion(input: AcceptProjectDeletion): ReturnType<typeof acceptProjectDeletion>;
  recoverProjectDeletion(command: ProjectDeletionCommand): ReturnType<typeof recoverProjectDeletion>;
  getProjectDeletion(operationId: string): ReturnType<typeof readProjectDeletion>;
  getProjectDeletionPaths(projectId: string): ReturnType<typeof readProjectDeletionPaths>;
  getProjectDeletionInventory(projectId: string): ProjectDeletionInventory;
  getProjectStorageLocations(projectId: string): ReturnType<ReturnType<typeof createProjectStorageLocations>['locations']>;
  getProjectStorageView(projectId: string): ReturnType<typeof storageTransitionView>;
  getStorageTransition(operationId: string): ReturnType<typeof readStorageTransition>;
  assertStorageTransitionQuiescent(projectId: string): void;
  acceptStorageTransition(input: AcceptStorageTransition): StoredOperation;
  claimStorageTransition(operationId: string): StorageTransition;
  advanceStorageTransition(operationId: string, generation: number, step: StorageTransition['step'], state: StorageTransition['state'], reason: string | null, destinationIdentity?: ProjectStorageObjectIdentity): void;
  completeStorageTransition(operationId: string, generation: number, destination: ProjectStorageObjectIdentity): void;
  interruptStorageTransitions(): void;
  recordProjectStorageLocation(observation: ProjectStorageRootObservation): ReturnType<ReturnType<typeof createProjectStorageLocations>['record']>;
  assertProjectStorageLocation(observation: ProjectStorageRootObservation): void;
  getAttemptProjectId(attemptId: string): string;
  getAttemptWorkspaceReference(attemptId: string): string;
  finalizeProjectDeletion(command: FinalizeProjectDeletion): { operation_id: string; state: 'succeeded' };
  captureLocalHost(): void;
  getOperationSummary(query: OperationSummaryQuery): ReturnType<typeof readOperationSummary>;
  getContextDiagnostics(context: DiagnosticContext): ReturnType<typeof readContextDiagnostics>;
  getDiagnosticContext(context: DiagnosticContext): ReturnType<typeof diagnosticContext>;
  acceptDiagnostic(command: DiagnosticCommand): ReturnType<typeof acceptDiagnostic>;
  recoverDiagnostic(command: DiagnosticCommand): StoredOperation | null;
  finishDiagnostic(command: DiagnosticCommand, results: ContextDiagnostic[]): void;
  interruptDiagnostics(): void;
  acceptCreation(command: CreationCommand): ReturnType<typeof acceptCreation>;
  acceptCreationReconciliation(command: ReconcileCreationCommand): ReturnType<typeof acceptCreationReconciliation>;
  finishCreationReconciliation(operationId: string,diagnostic: string | null): void;
  recoverCreation(command: CreationCommand): StoredOperation | null;
  getCreation(id: string): ReturnType<typeof readCreation>;
  recordCreationStep(id: string, step: CreationStep['step'], state: CreationStep['state'], baselineSha?: string): void;
  completeCreation(id: string): void;
  failCreation(id: string, diagnostic: string): void;
  interruptCreations(): void;
  recoverProjectImport(command: ProjectImportCommand): StoredOperation | null;
  acceptProjectImport(command: ProjectImportCommand, plan: ProjectImportPlan): ProjectImportAcceptance;
  getProjectImport(id: string): ProjectImportView;
  getProjectImportWork(id: string): ProjectImportWork;
  advanceProjectImport(id: string, revision: number, patch: ProjectImportAdvance): ProjectImportView;
  registerProjectImport(id: string, revision: number, completion: ProjectImportCompletion): ProjectImportView;
  recordProjectImportSetupFiles(id: string, revision: number, commitSha: string | null): ProjectImportView;
  recordProjectImportSetupLabels(id: string, revision: number): ProjectImportView;
  recordProjectImportSetupBoard(id: string, revision: number, update: ProjectImportBoardUpdate): ProjectImportView;
  selectProjectImportBoard(input: ProjectImportBoardSelectionCommand): ProjectImportBoardSelectionAcceptance;
  completeProjectImportSetup(id: string, revision: number, githubProject: NonNullable<ProjectConfiguration['github_project']> | null): ProjectImportView;
  completeProjectImport(id: string, revision: number, completion: ProjectImportCompletion): ProjectImportView;
  failProjectImport(id: string, revision: number, diagnostic: string, cleanup: ProjectImportCleanup): ProjectImportView;
  resumableProjectImports(): string[];
  listImportBoardOperations(importId: string): CreationBoardOperation[];
  recordImportBoardIntent(input: ImportBoardOperationIntent): CreationBoardOperation;
  claimImportBoardOperation(operationId: string, revision: number): CreationBoardOperation | null;
  markImportBoardOperationSent(operationId: string, revision: number): CreationBoardOperation;
  finishImportBoardOperation(operationId: string, revision: number, state: 'confirmed' | 'failed_known' | 'unknown', receipt: NonNullable<CreationBoardOperation['receipt']> | null, reason: string | null): CreationBoardOperation;
  listFlowBoardOperations(projectId: string): CreationBoardOperation[];
  recordFlowBoardIntent(input: FlowBoardOperationIntent): CreationBoardOperation;
  claimFlowBoardOperation(operationId: string, revision: number): CreationBoardOperation | null;
  markFlowBoardOperationSent(operationId: string, revision: number): CreationBoardOperation;
  finishFlowBoardOperation(operationId: string, revision: number, state: 'confirmed' | 'failed_known' | 'unknown', receipt: NonNullable<CreationBoardOperation['receipt']> | null, reason: string | null): CreationBoardOperation;
  recordCreationBoardIntent(input: BoardOperationIntent): CreationBoardOperation;
  getCreationBoardOperation(operationId: string): CreationBoardOperation;
  claimCreationBoardOperation(operationId: string, revision: number): CreationBoardOperation | null;
  markCreationBoardOperationSent(operationId: string, revision: number): CreationBoardOperation;
  finishCreationBoardOperation(operationId: string, revision: number, state: 'confirmed' | 'failed_known' | 'unknown', receipt: NonNullable<CreationBoardOperation['receipt']> | null, reason: string | null): CreationBoardOperation;
  listAttempts(query: AttemptListQuery): ReturnType<typeof readAttemptPage>;
  getAttemptBlock(id: string): ReturnType<typeof readAttemptBlock>;
  recoverAttemptDecision(command: AttemptDecisionCommand): StoredOperation | null;
  acceptAttemptDecision(command: AttemptDecisionCommand): ReturnType<typeof acceptAttemptDecision>;
  getAttemptDetail(id: string, query: AttemptDetailQuery): ReturnType<typeof readAttemptDetail>;
  getDeliveryDetail(id: string, query: DeliveryDetailQuery): ReturnType<typeof readDeliveryDetail>;
  recordEffectIntent(input: EffectIntent): ReturnType<typeof recordEffectIntent>;
  getEffect(id: string): ReturnType<typeof readEffect>;
  claimEffect(id: string, revision: number, sourceOperationId?: string): boolean;
  assertEffectAuthorized(id: string, sourceOperationId: string): void;
  finishEffect(...args: Parameters<typeof finishEffect> extends [unknown, ...infer Rest] ? Rest : never): void;
  getEffects(attemptId: string): ReturnType<typeof effectsFor>;
  getPublicationSnapshot(attemptId: string, deliveryId?: string): ReturnType<typeof publicationSnapshot>;
  getPublicationSummary(attemptId: string, deliveryId?: string): ReturnType<typeof publicationSummary>;
  assertPublicationEligible(attemptId: string, deliveryId: string, explicit: boolean): void;
  recordAuthority(id: string, stamp: string, observation: AuthorityObservation): void;
  finalizeICR(id: string, deliveryId: string, stamp: string, explicit: boolean): void;
  getWorkspaceCleanup(id: string): import('#contracts').WorkspaceCleanup;
  recordWorkspaceCleanup(id: string, state: 'completed' | 'pending', reason: string | null): void;
  getWorkspaceCleanupCandidates(): string[];
  recoverPublication(command: PublicationCommand): StoredOperation | null;
  acceptPublication(command: PublicationCommand): ReturnType<typeof acceptPublication>;
  finishPublicationRequest(id: string, state: 'succeeded' | 'failed' | 'unknown', diagnostic: string | null): void;
  getAuthorityCandidates(): string[];
  recordControllerAccount(expectedRevision: number, observedAccountId: string | null): void;
  getPassageForAttempt(attemptId: string, passageId: string): ReturnType<typeof readOwnedPassage>;
  getResources(attemptId: string): ReturnType<typeof readResources>;
  getResourceSnapshot(attemptId: string, resourceId: string): ResourceSnapshot;
  validatePreviousAttempt(id: string, projectId: string, issueId: string, successorPreparationId?: string): void;
  recoverRecovery(command: RecoveryCommand): StoredOperation | null;
  acceptRecovery(command: RecoveryCommand, snapshotStamp?: string): { operation: StoredOperation; created: boolean };
  finishRecovery(operationId: string, outcome: 'confirmed' | 'failed' | 'unknown'): void;
  getQuestion(attemptId: string, questionId: string): Editable<Question>;
  recordAnswer(command: AnswerCommand): StoredOperation;
  markAnswerUnknown(command: AnswerCommand): void;
  recoverAnswer(command: AnswerCommand): StoredOperation | null;
  getMeasurements(attemptId: string): AttemptMeasurements;
  expireLimits(): string[];
  getScopeCandidates(): PassageBinding[];
  getRounds(attemptId: string): RoundHistory;
  getProducerResult(deliveryId: string): ProducerResult;
  beginReview(deliveryId: string): Review | null;
  getReview(deliveryId: string): Review | null;
  getOpenFindings(attemptId: string, beforeRound: number): Finding[];
  getPendingFindingDisputes(attemptId: string, round: number): import('#contracts').FindingDispute[];
  recordReviewWorkspace(deliveryId: string, ready: boolean, diagnostic: string | null): void;
  recordReviewIntegrity(binding: PassageBinding, valid: boolean): void;
  beginCorrection(deliveryId: string): CorrectionPlan | null;
  beginIntegration(deliveryId: string, operationId: string, target: IntegrationPlan): CorrectionPlan | null;
  getIntegrationTarget(deliveryId: string): IntegrationPlan | null;
  onResultAccepted(listener: (binding: PassageBinding) => void): () => void;
  getDelivery(id: string): DeliveryView;
  getRoundBaseSha(attemptId: string, round: number): string;
  beginCapture(id: string): CaptureClaim | null;
  finishCapture(claim: CaptureClaim, content: CapturedContent | null, diagnostic: string | null): void;
  recoverCaptureRetry(command: RetryCaptureCommand): StoredOperation | null;
  retryCapture(command: RetryCaptureCommand): { operation: StoredOperation; claim: CaptureClaim | null };
  createAttempt(input: CreateAttempt): { created: boolean; operation: StoredOperation };
  recoverAttempt(command: AttemptCommand): StoredOperation | null;
  getAttempt(id: string): AttemptStatus;
  getAttemptCapture(id: string): AttemptCapture;
  getAttemptWorkspaceBinding(id: string): AttemptWorkspaceBinding;
  listRetainedHistoryMigrationCandidates(currentAttemptId: string): RetainedHistoryMigrationCandidate[];
  getRetainedHistoryMigration(attemptId: string): ReturnType<ReturnType<typeof createRetainedHistoryMigrations>['get']>;
  beginRetainedHistoryMigration(input: RetainedHistoryMigrationInput): void;
  recordRetainedHistoryMigrationDestination(attemptId: string, identity: string): void;
  blockRetainedHistoryMigration(attemptId: string, reason: string): void;
  completeRetainedHistoryMigration(attemptId: string, refsSha256: string, refCount: number, destinationIdentity: string): void;
  recordWorkspaceSnapshot(id: string, snapshot: AttemptWorkspaceSnapshot): void;
  recordWorkspace(id: string, state: 'starting' | 'ready' | 'failed', owned: boolean, diagnostic: string | null): void;
  recordDispatchFailure(id: string, code: string): void;
  recordImplementationBlocked(id: string): void;
  interruptAttempts(): void;
  executionPersistence(): ExecutionPersistence;
  getPreparation(id: string): StoredPreparation;
  recoverPreparationCommand(command: PreparationCommand): StoredOperation | null;
  savePreparation(input: SavePreparation): StoredOperation;
  getSettings(): FactorySettings;
  getLinkedGitHubAccount(): { id: string; login: string } | null;
  getDiagnostics(): StorageDiagnostics;
  checkHealth(): void;
  getSettingsETag(): string;
  getOperation(operationId: string): StoredOperation | null;
  getCompletedProjectDeletion(operationId: string): ReturnType<typeof readCompletedProjectDeletion>;
  hasUncertainAccountCleanup(operationId: string): boolean;
  saveTimeDefaults(input: SaveTimeDefaults): StoredOperation;
  getEvents(query: EventQuery, through?: string, order?: 'asc' | 'desc', includeTechnical?: boolean): EventPage;
  getGlobalConfiguration(): Editable<SettingsView>;
  getProject(projectId: string): Editable<ProjectDetail>;
  listProjects(query: CatalogQuery): ProjectPage;
  getConfiguration(projectId: string): Editable<ConfigurationView>;
  recoverConfigurationCommand(command: ConfigurationCommand): StoredOperation | null;
  registerProject(input: RegisterProject): StoredOperation;
  saveSettings(input: SaveSettings): StoredOperation;
  saveConfiguration(input: SaveConfiguration): StoredOperation;
  getAttemptSource(id: string): 'automatic' | 'retry' | 'manual';
  getQueueCycle(accountId: string, projectId: string, issueId: string): QueueCycle | null;
  getLatestIssueAttempt(repositoryId: string, issueId: string): { id: string; active: boolean } | null;
  getLatestProjectIssueAttempt(projectId: string, repositoryId: string, issueId: string): { id: string; active: boolean } | null;
  savePipelineChange(command: PipelineChange): StoredOperation;
  /** An operator command (Executar, or a move between Backlog and Ready): registered before any GitHub write, concluded with its result (migration-free: the result is the event type). */
  registerIssueCommand(command: IssueCommand): { replayed: boolean; state: IssueCommandState };
  assertIssueCommandRegistered(operationId: string, projectId: string, kind: IssueCommandKind): void;
  /** The operation exists for this installation and account as one of these kinds: what the GitHub writer checks by itself. */
  isIssueCommandRegistered(operationId: string, kinds: readonly OperatorCommandKind[]): boolean;
  finishIssueCommand(operationId: string, projectId: string, kind: IssueCommandKind, result: IssueCommandResult): void;
  registerFlowSetupCommand(input: { operationId: string; projectId: string; body: FlowSetupRequest }): { replayed: boolean; finished: boolean; outcome: FlowSetupOutcome | null };
  assertFlowSetupCommandRegistered(operationId: string, projectId: string): void;
  finishFlowSetupCommand(operationId: string, projectId: string, outcome: FlowSetupOutcome): OperationReceipt;
  setProjectGitHubMapping(projectId: string, githubProject: NonNullable<ProjectConfiguration['github_project']>): void;
  /** Puts the issue in the Fila Ready as an operation (Reexecutar with the esteira busy). */
  openQueueCycle(accountId: string, projectId: string, issueId: string): { opened: boolean; cycleNumber: number };
  /** Ends the open Fila Ready cycle of an issue the operator moved out of Ready. */
  closeQueueCycle(accountId: string, projectId: string, issueId: string): void;
  /** Ajustes da issue (migração 063). */
  getIssueSettings(projectId: string, issueId: string): StoredIssueSettings;
  changeIssueSettings(command: IssueSettingsCommand): StoredOperation;
  listAdjustedIssues(projectId: string): Set<string>;
  getProfileStates(ids: readonly string[]): ProfileState[];
  getIssueHistory(projectId: string, issueId: string): IssueHistory | null;
  recordQueueObservations(observations: readonly QueueCycleObservation[]): void;
  /** Records `board.updated` for the project; null when the project is gone or being deleted. */
  recordBoardUpdate(projectId: string): string | null;
  close(): void;
}

export interface StorageOptions {
  readonly dataDirectory: string;
  readonly busyTimeoutMs?: number;
}

export function openStorage(options: StorageOptions): Storage {
  return openStorageWithSchema(options);
}

function openStorageWithSchema(options: StorageOptions): Storage {
  const timeout = options.busyTimeoutMs ?? 5000;
  if (!options.dataDirectory.trim() || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000) {
    throw new StorageError('STORAGE_CONFIGURATION_INVALID');
  }
  const directory = resolve(options.dataDirectory);
  const filename = resolve(directory, 'factory.sqlite');
  const resources = loadSchemaRecognitionResources();
  let db: Database.Database | undefined;
  try {
    let snapshot: DatabaseSnapshot | null = null;
    let preflight: DatabaseRecognition | null = null;
    if (existsSync(filename)) {
      snapshot = captureDatabaseSnapshot(filename);
      preflight = inspectExistingDatabase(filename, timeout, resources);
      assertDatabaseSnapshotUnchanged(filename, snapshot);
    } else assertNoOrphanedDatabaseSidecars(filename);
    mkdirSync(directory, { recursive: true });
    db = new Database(filename, { timeout });
    // An upgrade migration may rebuild a table that others reference, which SQLite only allows with foreign keys off (the upgrade
    // itself ends with foreign_key_check). They are on again before anything else uses the connection.
    db.pragma(`foreign_keys = ${preflight && ['previous-direct', 'previous-ledger', 'older-direct', 'older-ledger'].includes(preflight.kind) ? 'OFF' : 'ON'}`);
    const connection = db;
    let recognition = connection.transaction(() => {
      const current = inspectHistory(connection, resources);
      if (preflight && (current.kind !== preflight.kind || current.schemaVersion !== preflight.schemaVersion)) {
        throw new StorageError('DATABASE_CHANGED_DURING_OPEN');
      }
      if (current.kind === 'empty' || current.kind === 'direct' || current.kind === 'historical-ledger') return current;
      return upgradeRecognizedSchema(connection, resources);
    }).immediate();
    db.pragma('foreign_keys = ON');
    if (recognition.kind === 'empty') {
      recognition = initializeSchema(connection, () => seedSettings(connection), resources);
    }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    const foreignKeys: unknown = db.pragma('foreign_keys', { simple: true });
    const journalMode: unknown = db.pragma('journal_mode', { simple: true });
    const synchronous: unknown = db.pragma('synchronous', { simple: true });
    const busyTimeout: unknown = db.pragma('busy_timeout', { simple: true });
    if (foreignKeys !== 1 || journalMode !== 'wal' || synchronous !== 2 || busyTimeout !== timeout) {
      throw new StorageError('STORAGE_PRAGMA_MISMATCH');
    }
    const projectDeletions = createProjectDeletionPersistence(connection);
    const projectStorageLocations = createProjectStorageLocations(connection);
    const retainedHistoryMigrations = createRetainedHistoryMigrations(connection);
    const resultListeners = new Set<(binding: PassageBinding) => void>();
    const controllerInstanceId = randomUUID();
    interruptNotificationDispatches(connection);
    interruptStorageTransitions(connection);
    const diagnostics: StorageDiagnostics = Object.freeze({
      foreignKeys, journalMode, synchronous, busyTimeoutMs: timeout, schemaVersion: recognition.schemaVersion,
    });
    return {
      controllerInstanceId,
      deletionWorker: createDeletionWorkerPersistence(connection, directory),
      getProjectDeletionPaths: projectId => guarded(() => connection.transaction(() => readProjectDeletionPaths(connection, projectId, directory))()),
      acceptProjectDeletion: input => guarded(() => acceptProjectDeletion(connection, directory, input)),
      claimNotification: command => guarded(() => claimNotification(connection, command)),
      recordNotificationReceipt: command => guarded(() => recordNotificationReceipt(connection, command)),
      recoverProjectDeletion: command => guarded(() => connection.transaction(() => recoverProjectDeletion(connection, command))()),
      getProjectDeletion: operationId => guarded(() => connection.transaction(() => readProjectDeletion(connection, operationId))()),
      getProjectDeletionInventory: projectId => guarded(() => projectDeletions.inventory(projectId)),
      getProjectStorageLocations: projectId => guarded(() => connection.transaction(() => projectStorageLocations.locations(projectId))()),
      getProjectStorageView: projectId => guarded(() => connection.transaction(() => storageTransitionView(connection, projectId))()),
      getStorageTransition: operationId => guarded(() => connection.transaction(() => readStorageTransition(connection, operationId))()),
      assertStorageTransitionQuiescent: projectId => guarded(() => connection.transaction(() => assertStorageTransitionQuiescent(connection, projectId))()),
      acceptStorageTransition: input => guarded(() => acceptStorageTransition(connection, input)),
      claimStorageTransition: operationId => guarded(() => claimStorageTransition(connection, operationId)),
      advanceStorageTransition: (operationId, generation, step, state, reason, destinationIdentity) => guarded(() => advanceStorageTransition(connection, operationId, generation, step, state, reason, destinationIdentity)),
      completeStorageTransition: (operationId, generation, destination) => guarded(() => completeStorageTransition(connection, operationId, generation, destination)),
      interruptStorageTransitions: () => guarded(() => interruptStorageTransitions(connection)),
      recordProjectStorageLocation: observation => guarded(() => projectStorageLocations.record(observation)),
      assertProjectStorageLocation: observation => guarded(() => connection.transaction(() => projectStorageLocations.assertCurrent(observation))()),
      getAttemptProjectId: id => guarded(() => readAttemptProjectId(connection, id)),
      getAttemptWorkspaceReference: id => guarded(() => connection.transaction(() => readAttemptWorkspaceReference(connection, id))()),
      getAttemptWorkspaceBinding: id => guarded(() => connection.transaction(() => readAttemptWorkspaceBinding(connection, id))()),
      listRetainedHistoryMigrationCandidates: id => guarded(() => connection.transaction(() => retainedHistoryMigrations.candidates(id))()),
      getRetainedHistoryMigration: id => guarded(() => connection.transaction(() => retainedHistoryMigrations.get(id))()),
      beginRetainedHistoryMigration: input => guarded(() => retainedHistoryMigrations.begin(input)),
      recordRetainedHistoryMigrationDestination: (id, identity) => guarded(() => retainedHistoryMigrations.recordDestinationIdentity(id, identity)),
      blockRetainedHistoryMigration: (id, reason) => guarded(() => retainedHistoryMigrations.block(id, reason)),
      completeRetainedHistoryMigration: (id, refsSha256, refCount, identity) => guarded(() => retainedHistoryMigrations.complete(id, refsSha256, refCount, identity)),
      finalizeProjectDeletion: command => guarded(() => projectDeletions.finalize(command)),
      captureLocalHost: () => guarded(() => captureLocalHost(connection)),
      listAttempts: query => guarded(() => connection.transaction(() => readAttemptPage(connection, query))()),
      getAttemptBlock: id => guarded(() => connection.transaction(() => { readAttempt(connection, id); return readAttemptBlock(connection, id); })()),
      sealDeliveryTarget: plan => sealDeliveryTarget(connection,plan),
      getDeliveryTarget: id => readDeliveryTarget(connection,id),
      assertDeliveryTarget: id => assertDeliveryTarget(connection,id),
      findDeliveryTarget: (attemptId,deliveryId) => findDeliveryTarget(connection,attemptId,deliveryId),
      recoverAttemptDecision: command => guarded(() => connection.transaction(() => recoverAttemptDecision(connection, command))()),
      acceptAttemptDecision: command => acceptAttemptDecision(connection, command),
      getAttemptDetail: (id, query) => guarded(() => connection.transaction(() => readAttemptDetail(connection, id, query))()),
      getDeliveryDetail: (id, query) => guarded(() => connection.transaction(() => readDeliveryDetail(connection, id, query))()),
      recordEffectIntent: input => recordEffectIntent(connection, input),
      getEffect: id => guarded(() => connection.transaction(() => readEffect(connection, id))()),
      claimEffect: (id, revision, sourceOperationId) => claimEffect(connection, id, revision, sourceOperationId),
      assertEffectAuthorized: (id, sourceOperationId) => guarded(() => connection.transaction(() => assertEffectAuthorized(connection,id,sourceOperationId))()),
      finishEffect: (...args) => finishEffect(connection, ...args),
      getEffects: id => guarded(() => connection.transaction(() => effectsFor(connection, id))()),
      getPublicationSnapshot: (id, deliveryId) => guarded(() => connection.transaction(() => publicationSnapshot(connection, id, deliveryId))()),
      getPublicationSummary: (id, deliveryId) => guarded(() => connection.transaction(() => publicationSummary(connection, id, deliveryId))()),
      assertPublicationEligible: (id, deliveryId, explicit) => guarded(() => connection.transaction(() => assertPublicationEligible(connection, id, deliveryId, explicit))()),
      recordAuthority: (id, stamp, observation) => recordAuthority(connection, id, stamp, observation),
      finalizeICR: (id, deliveryId, stamp, explicit) => finalizeICR(connection, id, deliveryId, stamp, explicit),
      getWorkspaceCleanup: (id) => guarded(() => readWorkspaceCleanup(connection, id)),
      recordWorkspaceCleanup: (id, state, reason) => recordWorkspaceCleanup(connection, id, state, reason),
      getWorkspaceCleanupCandidates: () => guarded(() => workspaceCleanupCandidates(connection)),
      recoverPublication: command => guarded(() => connection.transaction(() => recoverPublication(connection, command))()),
      acceptPublication: command => acceptPublication(connection, command),
      finishPublicationRequest: (id, state, diagnostic) => finishPublicationRequest(connection, id, state, diagnostic),
      getAuthorityCandidates: () => guarded(() => connection.prepare<[string | null], { id: string }>('SELECT id FROM attempts WHERE account_id IS ? AND result IS NULL ORDER BY created_at_ms,id').all(readSettings(connection).account_id).map(a => a.id)),
      recordControllerAccount: (expectedRevision, observedAccountId) => guarded(() => connection.transaction(() => {
        const settings = readSettings(connection);
        if (settings.revision !== expectedRevision) throw new OperationError(412,'REVISION_CONFLICT','The configured account changed during observation.');
        connection.prepare(`INSERT INTO controller_authority(id,configured_account_id,observed_account_id,dispatch_paused,observed_at_ms) VALUES ('local',?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET configured_account_id=excluded.configured_account_id,observed_account_id=excluded.observed_account_id,dispatch_paused=excluded.dispatch_paused,observed_at_ms=excluded.observed_at_ms`)
          .run(settings.account_id,observedAccountId,observedAccountId !== null && observedAccountId === settings.account_id ? 0 : 1,Date.now());
      }).immediate()),
      getPassageForAttempt: (id, passageId) => guarded(() => connection.transaction(() => readOwnedPassage(connection, id, passageId))()),
      getResources: id => guarded(() => connection.transaction(() => readResources(connection, id))()),
      getResourceSnapshot: (id, resourceId) => guarded(() => connection.transaction(() => resourceSnapshot(connection, id, resourceId))()),
      validatePreviousAttempt: (id, projectId, issueId, successorPreparationId) => guarded(() => connection.transaction(() => validatePreviousAttempt(connection, id, projectId, issueId, successorPreparationId))()),
      recoverRecovery: command => guarded(() => connection.transaction(() => recoverRecovery(connection, command))()),
      acceptRecovery: (command, stamp) => acceptRecovery(connection, command, stamp),
      finishRecovery: (id, outcome) => finishRecovery(connection, id, outcome),
      getQuestion: (id, q) => guarded(() => connection.transaction(() => readQuestion(connection, id, q))()),
      recordAnswer: command => recordAnswer(connection, command),
      markAnswerUnknown: command => guarded(() => connection.transaction(() => {
        const changed = connection.prepare("UPDATE execution_questions SET state='delivery_unknown',revision=revision+1 WHERE id=? AND attempt_id=? AND answer_operation_id=? AND state IN ('recorded','sending')")
          .run(command.questionId, command.attemptId, command.operationId);
        if (changed.changes) {
          connection.prepare('UPDATE attempts SET revision=revision+1,updated_at_ms=? WHERE id=?').run(Date.now(), command.attemptId);
          attemptEvent(connection, command.attemptId, 'question.answer-unknown');
        }
      }).immediate()),
      recoverAnswer: command => guarded(() => connection.transaction(() => recoverAnswer(connection, command))()),
      getMeasurements: id => guarded(() => connection.transaction(() => readMeasurements(connection, id))()),
      expireLimits: () => guarded(() => connection.transaction(() => expireLimits(connection)).immediate()),
      getScopeCandidates: () => guarded(() => connection.transaction(() => connection.prepare<[string | null], PassageBinding>(`SELECT p.attempt_id AS attemptId,p.id AS passageId,p.role,p.round_number AS round,p.delivery_version AS deliveryVersion
        FROM passages p JOIN attempts a ON a.id=p.attempt_id WHERE a.account_id IS ? AND a.result IS NULL AND a.suspension IS NULL AND p.state='ready'
        AND NOT EXISTS (SELECT 1 FROM passage_results r WHERE r.passage_id=p.id)`).all(readSettings(connection).account_id))()),
      getRounds: id => guarded(() => connection.transaction(() => readRounds(connection, id))()),
      getProducerResult: id => guarded(() => connection.transaction(() => {
        const delivery = deliveryView(connection, id).delivery;
        const result = createExecutionPersistence(connection).getResult({ passageId: delivery.producerPassageId });
        if (!Value.Check(ProducerResult, result)) throw new StorageError('OPERATION_DATA_INVALID'); return result;
      })()),
      beginReview: id => beginReview(connection, id),
      getReview: id => guarded(() => connection.transaction(() => readReview(connection, id))()),
      getOpenFindings: (id, round) => guarded(() => connection.transaction(() => { readAttempt(connection, id); return openFindings(connection, id, round); })()),
      getPendingFindingDisputes: (id, round) => guarded(() => connection.transaction(() => { readAttempt(connection, id); return pendingDisputes(connection, id, round); })()),
      recordReviewWorkspace: (id, ready, code) => recordReviewWorkspace(connection, id, ready, code),
      recordReviewIntegrity: (binding, valid) => recordReviewIntegrity(connection, binding, valid),
      beginCorrection: id => beginCorrection(connection, id),
      beginIntegration: (id,operationId,target) => beginIntegration(connection,id,operationId,target),
      getIntegrationTarget: id => integrationTarget(connection,id),
      onResultAccepted: (listener) => { resultListeners.add(listener); return () => { resultListeners.delete(listener); }; },
      getDelivery: (id) => guarded(() => connection.transaction(() => deliveryView(connection, id))()),
      getRoundBaseSha: (attemptId, round) => guarded(() => connection.transaction(() => roundBaseSha(connection, attemptId, round))()),
      beginCapture: (id) => beginCapture(connection, id),
      finishCapture: (claim, content, diagnostic) => finishCapture(connection, claim, content, diagnostic),
      recoverCaptureRetry: (command) => guarded(() => connection.transaction(() => recoverCaptureRetry(connection, command))()),
      retryCapture: (command) => retryCapture(connection, command),
      terminalRecoveryCandidates: () => terminalRecoveryCandidates(connection),
      reconcileTerminalAvailability: (candidate, observation) => reconcileTerminalAvailability(connection, candidate, observation),
      createAttempt: (input) => createAttempt(connection, input),
      recoverAttempt: (command) => guarded(() => connection.transaction(() => recoverAttempt(connection, command))()),
      getAttempt: (id) => guarded(() => connection.transaction(() => readAttempt(connection, id))()),
      getAttemptCapture: (id) => guarded(() => connection.transaction(() => readCapture(connection, id))()),
      recordWorkspaceSnapshot: (id, snapshot) => recordWorkspaceSnapshot(connection, id, snapshot),
      recordWorkspace: (id, state, owned, diagnostic) => recordWorkspace(connection, id, state, owned, diagnostic),
      recordDispatchFailure: (id, code) => recordDispatchFailure(connection, id, code),
      recordImplementationBlocked: id => recordImplementationBlocked(connection, id),
      interruptAttempts: () => { if (connection.open) interruptAttempts(connection); },
      executionPersistence: () => createExecutionPersistence(connection, binding => { for (const listener of resultListeners) listener(binding); }),
      getPreparation: (id) => guarded(() => connection.transaction(() => readPreparation(connection, id))()),
      recoverPreparationCommand: (command) => guarded(() => connection.transaction(() => recoverPreparationCommand(connection, command))()),
      savePreparation: (input) => savePreparation(connection, input),
      acceptCreation: command => acceptCreation(connection, command),
      acceptCreationReconciliation: command => acceptCreationReconciliation(connection,command),
      finishCreationReconciliation: (operationId,diagnostic) => finishCreationReconciliation(connection,operationId,diagnostic),
      recoverCreation: command => guarded(() => connection.transaction(() => recoverCreation(connection, command))()),
      getCreation: id => guarded(() => connection.transaction(() => readCreation(connection, id))()),
      recordCreationStep: (id, step, state, sha) => recordCreationStep(connection, id, step, state, sha),
      completeCreation: id => completeCreation(connection, id),
      failCreation: (id, diagnostic) => failCreation(connection, id, diagnostic),
      interruptCreations: () => interruptCreations(connection),
      recoverProjectImport: command => guarded(() => connection.transaction(() => recoverProjectImport(connection, command))()),
      acceptProjectImport: (command, plan) => acceptProjectImport(connection, command, plan),
      getProjectImport: id => readProjectImport(connection, id),
      getProjectImportWork: id => readProjectImportWork(connection, id),
      advanceProjectImport: (id, revision, patch) => advanceProjectImport(connection, id, revision, patch),
      registerProjectImport: (id, revision, completion) => registerProjectImport(connection, id, revision, completion),
      recordProjectImportSetupFiles: (id, revision, commitSha) => recordProjectImportSetupFiles(connection, id, revision, commitSha),
      recordProjectImportSetupLabels: (id, revision) => recordProjectImportSetupLabels(connection, id, revision),
      recordProjectImportSetupBoard: (id, revision, update) => recordProjectImportSetupBoard(connection, id, revision, update),
      selectProjectImportBoard: input => selectProjectImportBoard(connection, input),
      completeProjectImportSetup: (id, revision, githubProject) => completeProjectImportSetup(connection, id, revision, githubProject),
      completeProjectImport: (id, revision, completion) => completeProjectImport(connection, id, revision, completion),
      failProjectImport: (id, revision, diagnostic, cleanup) => failProjectImport(connection, id, revision, diagnostic, cleanup),
      resumableProjectImports: () => guarded(() => resumableProjectImports(connection)),
      listImportBoardOperations: importId => guarded(() => connection.transaction(() => listImportBoardOperations(connection, importId))()),
      recordImportBoardIntent: input => guarded(() => recordImportBoardIntent(connection, input)),
      claimImportBoardOperation: (id, revision) => guarded(() => claimImportBoardOperation(connection, id, revision)),
      markImportBoardOperationSent: (id, revision) => guarded(() => markImportBoardOperationSent(connection, id, revision)),
      finishImportBoardOperation: (id, revision, state, receipt, reason) => guarded(() => finishImportBoardOperation(connection, id, revision, state, receipt, reason)),
      listFlowBoardOperations: projectId => guarded(() => connection.transaction(() => listFlowBoardOperations(connection, projectId))()),
      recordFlowBoardIntent: input => guarded(() => recordFlowBoardIntent(connection, input)),
      claimFlowBoardOperation: (id, revision) => guarded(() => claimFlowBoardOperation(connection, id, revision)),
      markFlowBoardOperationSent: (id, revision) => guarded(() => markFlowBoardOperationSent(connection, id, revision)),
      finishFlowBoardOperation: (id, revision, state, receipt, reason) => guarded(() => finishFlowBoardOperation(connection, id, revision, state, receipt, reason)),
      recordCreationBoardIntent: input => recordCreationBoardIntent(connection, input),
      getCreationBoardOperation: id => guarded(() => connection.transaction(() => getCreationBoardOperation(connection, id))()),
      claimCreationBoardOperation: (id, revision) => claimCreationBoardOperation(connection, id, revision),
      markCreationBoardOperationSent: (id, revision) => markCreationBoardOperationSent(connection, id, revision),
      finishCreationBoardOperation: (id, revision, state, receipt, reason) => finishCreationBoardOperation(connection, id, revision, state, receipt, reason),
      getSettings: () => readSettings(connection),
      getLinkedGitHubAccount: () => guarded(() => readLinkedGitHubAccount(connection)),
      getSettingsETag: () => {
        const settings = readSettings(connection);
        return settingsETag(settings.installation_id, settings.revision);
      },
      getCompletedProjectDeletion: id => guarded(() => readCompletedProjectDeletion(connection, id)),
      getOperation: (id) => {
        try { return connection.transaction(() => readOperation(connection, id))(); }
        catch (error) {
          if (error instanceof StorageError || error instanceof OperationError) throw error;
          throw new StorageError('OPERATION_DATA_INVALID', { cause: error });
        }
      },
      hasUncertainAccountCleanup: (id) => guarded(() => connection.transaction(() => hasUncertainAccountCleanup(connection, id))()),
      saveTimeDefaults: (input) => saveTimeDefaults(connection, input),
      getEvents: (query, through, order, includeTechnical) => readEvents(connection, query, through, order, includeTechnical),
      getOperationSummary: query => guarded(() => connection.transaction(() => readOperationSummary(connection, query))()),
      getContextDiagnostics: context => guarded(() => connection.transaction(() => readContextDiagnostics(connection, context))()),
      getDiagnosticContext: context => guarded(() => connection.transaction(() => diagnosticContext(connection, context))()),
      acceptDiagnostic: command => acceptDiagnostic(connection, command),
      recoverDiagnostic: command => guarded(() => connection.transaction(() => recoverDiagnostic(connection, command))()),
      finishDiagnostic: (command, results) => finishDiagnostic(connection, command, results),
      interruptDiagnostics: () => { if (connection.open) interruptDiagnostics(connection); },
      getGlobalConfiguration: () => guarded(() => connection.transaction(() => {
        const view = readSettingsView(connection); return { view, etag: configurationETag(view) };
      })()),
      getProject: (id) => guarded(() => connection.transaction(() => {
        const view = readProject(connection, id); return { view, etag: `"${digest([view.project.id, view.project.current_revision_id, view.project.revision])}"` };
      })()),
      listProjects: (query) => guarded(() => connection.transaction(() => readProjects(connection, query))()),
      getConfiguration: (id) => guarded(() => connection.transaction(() => {
        const view = readConfiguration(connection, id); return { view, etag: configurationETag(view) };
      })()),
      recoverConfigurationCommand: (command) => guarded(() => connection.transaction(() => recoverConfigurationCommand(connection, command))()),
      registerProject: (input) => registerProject(connection, input),
      saveSettings: (input) => saveSettings(connection, input),
      saveConfiguration: (input) => saveConfiguration(connection, input),
      getAttemptSource: id => guarded(() => readAttemptSource(connection, id)),
      getQueueCycle: (accountId, projectId, issueId) => guarded(() => connection.transaction(() => readQueueCycle(connection, accountId, projectId, issueId))()),
      getLatestIssueAttempt: (repositoryId, issueId) => guarded(() => connection.transaction(() => latestIssueAttempt(connection, repositoryId, issueId))()),
      getLatestProjectIssueAttempt: (projectId, repositoryId, issueId) => guarded(() => connection.transaction(() => latestProjectIssueAttempt(connection, projectId, repositoryId, issueId))()),
      recordQueueObservations: observations => recordQueueObservations(connection, observations),
      recordBoardUpdate: projectId => guarded(() => recordBoardUpdate(connection, projectId)),
      savePipelineChange: command => savePipelineChange(connection, command),
      registerIssueCommand: command => registerIssueCommand(connection, command),
      assertIssueCommandRegistered: (operationId, projectId, kind) => guarded(() => assertIssueCommandRegistered(connection, operationId, projectId, kind)),
      isIssueCommandRegistered: (operationId, kinds) => guarded(() => isIssueCommandRegistered(connection, operationId, kinds)),
      finishIssueCommand: (operationId, projectId, kind, result) => finishIssueCommand(connection, operationId, projectId, kind, result),
      registerFlowSetupCommand: input => registerFlowSetupCommand(connection, input),
      assertFlowSetupCommandRegistered: (operationId, projectId) => guarded(() => assertFlowSetupCommandRegistered(connection, operationId, projectId)),
      finishFlowSetupCommand: (operationId, projectId, outcome) => finishFlowSetupCommand(connection, operationId, projectId, outcome),
      setProjectGitHubMapping: (projectId, githubProject) => guarded(() => connection.transaction(() => applyProjectGitHubMapping(connection, projectId, githubProject))()),
      openQueueCycle: (accountId, projectId, issueId) => guarded(() => openQueueCycle(connection, accountId, projectId, issueId)),
      closeQueueCycle: (accountId, projectId, issueId) => guarded(() => closeQueueCycle(connection, accountId, projectId, issueId)),
      getIssueSettings: (projectId, issueId) => readIssueSettings(connection, projectId, issueId),
      changeIssueSettings: command => changeIssueSettings(connection, command),
      listAdjustedIssues: projectId => guarded(() => listAdjustedIssues(connection, projectId)),
      getProfileStates: ids => guarded(() => readProfileStates(connection, ids)),
      getIssueHistory: (projectId, issueId) => guarded(() => readIssueHistory(connection, projectId, issueId)),
      getDiagnostics: () => diagnostics,
      checkHealth: () => { connection.prepare('SELECT 1').get(); },
      close: () => { if (connection.open) connection.close(); },
    };
  } catch (error) {
    if (db?.open) db.close();
    if (error instanceof StorageError) throw error;
    throw new StorageError('STORAGE_OPEN_FAILED', { cause: error });
  }
}
