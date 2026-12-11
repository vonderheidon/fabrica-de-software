import type { ExecutionCatalog, ExecutionProfileValue, ExecutionQuestion, ImplementerResult, PassageBinding, PassageRequest, PassageResult, ReviewerResult, RoleResourceReference, SkillResourceReference } from '#contracts';
import { createMaestriOmp } from './adapters/maestri-omp/adapter.js';
import { loadRoleResources } from './roles.js';
import { createToolRejectionLog, type ToolRejectionLog } from './rejection-log.js';

export type PassageHandle = Readonly<{ passageId: string }>;
import type { ExecutionCode } from './errors.js';
import type { ToolObservation } from '#contracts';
import type { AttemptAreaResolver } from '../workspaces/index.js';
export { ExecutionError, ResultValidationError,  type ExecutionCode,  } from './errors.js';
;
type PassageState = 'starting' | 'ready' | 'partial' | 'interrupted' | 'cancelled';
export interface PassageRecord {
  handle: PassageHandle; binding: PassageBinding; requestHash: string; state: PassageState;
  roleResource: RoleResourceReference; skillResource?: SkillResourceReference; terminalName: string; diagnostic: ExecutionCode | null;
  effectiveProfile: ExecutionProfileValue | null; executorVersion: string | null;
  terminalResourceName?: string; terminalId?: string | null; workspaceId?: string | null;
  attemptSessionId?: string; sessionDirectoryRelative?: string; terminalGeneration?: number; managedTerminalName?: string;
}
export interface AttemptSessionIdentity {
  id: string; attemptId: string; role: PassageBinding['role']; managedTerminalId: string;
  terminalName: string; terminalId: string | null; workspaceId: string | null; generation: number;
  terminalState: 'planned' | 'occupied' | 'available' | 'uncertain' | 'retired';
  state: 'reserved' | 'active' | 'completed' | 'uncertain' | 'interrupted';
  ompSessionId: string | null; sessionDirectoryRelative: string;
}
export interface ExecutionEvent { sequence: number; type: 'passage-ready' | 'question-raised' | 'question-answer-receipt' | 'result-accepted' | 'tracking-lost' | 'cleanup-updated'; code: ExecutionCode | null }
export interface ResultRecord { binding: PassageBinding; result: PassageResult; sha256: string; receiptId: string }
export interface QuestionRecord { binding: PassageBinding; questionId: string; question: ExecutionQuestion; sha256: string; scopeChange?: import('#contracts').ScopeChange }
export interface AnswerRecord { operationId: string; questionId: string; answer: string; state: 'recorded' | 'delivered' | 'delivery_unknown'; scopeDigest?: string }
export interface StopReceipt { passageId: string; state: 'requested' | 'confirmed' | 'uncertain' }

/** Synchronous durable operations supplied by the owning pipeline/storage composition.
 * reserve must reject conflicting identities and return an existing receipt for an identical request.
 * acceptResult/raiseQuestion/recordAnswer are atomic and idempotent; they commit before returning.
 * record and its event are atomic. Never substitute a volatile store in production.
 */
export interface ExecutionPersistence {
  reserve(input: PassageRecord, terminalAvailabilityConfirmed?: boolean): { created: boolean; record: PassageRecord };
  getAttemptSession(handle: PassageHandle, binding?: PassageBinding): AttemptSessionIdentity;
  allocateTerminal(handle: PassageHandle, binding?: PassageBinding): AttemptSessionIdentity;
  confirmTerminal(handle: PassageHandle, observation: { workspaceId: string; terminalId: string; ompSessionId: string }): void;
  claimContinuation(handle: PassageHandle): void;
  releaseOccupancy(handle: PassageHandle, state: 'released' | 'uncertain', reason: string | null): void;
  getPassage(handle: PassageHandle): PassageRecord;
  record(handle: PassageHandle, state: PassageState, code: ExecutionCode | null, event: ExecutionEvent['type']): void;
  /** Atomically save the observed exact profile/version, ready state and passage-ready event. */
  confirmReady(handle: PassageHandle, profile: ExecutionProfileValue, executorVersion: string): void;
  observe(handle: PassageHandle, after: number, limit: number): ExecutionEvent[];
  acceptResult(input: Omit<ResultRecord, 'receiptId'>): ResultRecord;
  getResult(handle: PassageHandle): ResultRecord | null;
  raiseQuestion(input: Omit<QuestionRecord, 'questionId'>): QuestionRecord;
  recordAnswer(handle: PassageHandle, questionId: string, answer: string, operationId: string): AnswerRecord;
  claimAnswer(handle: PassageHandle, operationId: string): boolean;
  confirmAnswer(handle: PassageHandle, operationId: string, state: AnswerRecord['state']): AnswerRecord;
  recordCancellation(attemptId: string, operationId: string): PassageHandle[];
  recordStop(handle: PassageHandle, receipt: StopReceipt): void;
}
export interface ExecutionHost {
  prepareTerminalLaunch?: (reference: { workspaceId: string; terminalName: string; generation?: number }, command: string) => Promise<string>;
  bindTerminalProcess?: (reference: { workspaceId: string; terminalName: string; terminalId: string; generation?: number }) => void;
  closeTerminalProcesses?: () => Promise<void>;
  /** Absolute POSIX paths of the Maestri CLI and OMP inside the container; nothing is discovered or guessed. */
  maestriExecutable: string; ompExecutable: string;
  /** Only the environment actually inherited by the anchor process. Not an HTTP DTO. */
  inheritedEnvironment: NodeJS.ProcessEnv;
  /** Author and committer of the commits the agents make: the linked GitHub account. `null` while no account is linked; a rejection stops the launch. */
  commitIdentity?: () => Promise<{ name: string; email: string } | null>;
  openExistingTerminal?: (reference: { workspaceId: string; terminalId: string }) => Promise<void>;
  /** Stops only the identified factory terminal's processes, preserving its canvas identity.
   * Acceptance alone does not confirm termination; confirmStoppedTerminal must observe it.
   */
  stopTerminal?: (reference: { workspaceId: string; terminalName: string; terminalId: string; generation?: number }) => Promise<void>;
  /** Only a process-local owned launch may be stopped before terminal handshake. */
  stopPendingTerminal?: (reference: { workspaceId: string; terminalName: string; terminalId?: string; generation?: number }) => Promise<boolean>;
  /** Optional host capability: true requires current observation of this exact factory
   * terminal identity and confirmation that its prior process and known writers are stopped.
   * It gates both reuse/replacement and cleanup; CLI acceptance or a missing list entry is insufficient.
   * Never supplied by HTTP, environment flags, executable discovery or a user-provided PID.
   */
  confirmStoppedTerminal?: (reference: { workspaceId: string; terminalName: string; terminalId?: string; generation?: number }) => Promise<boolean>;
}
/** One call of an entry point of the Guia: a Sessão do Guia lives outside attempts, so nothing here is a passage, binding or result. */
export interface GuideSessionRequest {
  projectId: string;
  /** The Pasta do projeto, where OMP runs. */
  cwd: string;
  profile: ExecutionProfileValue;
  /** Orientation of the role, sent first to a session this call opens. */
  briefing: string;
  /** Sent to the current session; a session this call opens starts with it after the briefing. */
  instruction?: string;
  /** Opens another session even when the project has one open. */
  newSession?: boolean;
  /** Called once when the session this call opens ends. */
  onEnded: () => void;
}
/** `focused` (only with action 'focused'): false when the host cannot bring a terminal to the front, so the session stays where it is. */
export interface GuideSessionOutcome { sessionId: string; terminalName: string; action: 'opened' | 'focused' | 'instructed'; focused?: boolean }
export interface ExecutionOptions {
  /** Polling of the end of the Sessões do Guia, in ms. Default 2000. */
  guidePollMs?: number;
  validatePassageScope?: (binding: PassageBinding) => Promise<void>;
  validateImplementerResult?: (binding: PassageBinding, result: ImplementerResult) => Promise<void>;
  validateReviewerResult?: (binding: PassageBinding, result?: ReviewerResult) => Promise<void>;
  dataDirectory: string; persistence: ExecutionPersistence; host?: ExecutionHost;
  /** Records why an official tool call was refused. createExecution defaults to a JSONL file in dataDirectory. */
  logRejection?: ToolRejectionLog;
  resolveHost?: () => Promise<ExecutionHost | undefined>;
  projectStorageRootForAttempt?: (attemptId: string, allocate?: boolean) => Promise<string>;
  projectStorageAreaForAttempt?: AttemptAreaResolver;
  /** Defaults to resources distributed next to the application. */
  roleDirectory?: string;
}
interface InteractionSurface {
  kind: 'terminal'; reference: string; available: boolean; reason: string | null;
  open: (() => Promise<void>) | null;
}
export interface Execution {
  observeManagedTerminal?: (reference: { workspaceId?: string; terminalName: string; terminalId?: string }) => Promise<'stopped' | 'running' | 'missing' | 'uncertain'>;
  reconcilePassageStop?: (handle: PassageHandle) => Promise<boolean>;
  /** Quiesce a live, completed reviewer before preparing its next immutable checkout. */
  preparePassageHandoff(source: PassageHandle): Promise<void>;
  getCatalog(): Promise<ExecutionCatalog>;
  continuePassage(source: PassageHandle, request: Omit<PassageRequest, 'cwd'> & { cwd?: string }): Promise<PassageRecord>;
  observeVersions(): Promise<ToolObservation[]>;
  roleResources(): RoleResourceReference[];
  preflight(): Promise<{ ready: boolean; code: ExecutionCode | null; ompVersion: string | null }>;
  startPassage(request: PassageRequest, signal?: AbortSignal): Promise<PassageRecord>;
  observe(handle: PassageHandle, cursor?: number): ExecutionEvent[];
  getResult(handle: PassageHandle): ResultRecord | null;
  answerQuestion(handle: PassageHandle, questionId: string, answer: string, operationId: string): Promise<AnswerRecord>;
  cancelAttempt(attemptId: string, operationId: string): Promise<StopReceipt[]>;
  interactionSurface(handle: PassageHandle): InteractionSurface;
  /** Opens the current Sessão do Guia of the project, focuses it or sends it the instruction; with `newSession`, always opens another. */
  openGuideSession(request: GuideSessionRequest): Promise<GuideSessionOutcome>;
  close(): Promise<void>;
}
export function createExecution(options: ExecutionOptions): Execution {
  // The adapter resolves the host into these same options, so default in place instead of copying.
  options.logRejection ??= createToolRejectionLog(options.dataDirectory);
  return createMaestriOmp(options, loadRoleResources(options.roleDirectory));
}
/** The orientation each profile role starts with: the role instructions of the attempt cycle; the Guia profile starts without extra guidance because the Guia's own instruction is the briefing of modules/guide. */
export function defaultProfileGuidance(): Record<'implementer' | 'reviewer' | 'guide', string> {
  const roles = loadRoleResources();
  return { implementer: roles.get('implementer')!.instructions, reviewer: roles.get('reviewer')!.instructions, guide: '' };
}
export type { PassageRequest, RoleResourceReference, SkillResourceReference };
export { withTerminalProcessGroups } from './terminal-processes.js';
export { launchCommand } from './adapters/maestri-omp/native.js';
export { createAiLogin, createCallbackRelayStarter, AiLoginError, containerInterfaceAddress, ompProviderOf, type AiLogin, type AiConnectedListener,  type AiLoginErrorCode,   type AiLoginRelayStarter } from './ai-login.js';
export { createFileAiConnection,    } from './ai-connection.js';
export { createPanelPortal,  PortalError, type PanelPortal, type PortalErrorCode } from './panel-portal.js';
