import { useEffect, useRef, useState } from 'react';
import type { ProfileType } from '#contracts';
import type { OnboardingController } from './useOnboarding.js';
import { ProfileForm } from '../projects/ProfileForm.js';
import { profileRoleLabels, profileRoleSymbols, profileSetupComplete, profileSetupRows } from '../projects/profile-roles.js';
import { ProjectsFolderPanel } from '../projects/ProjectsFolderPanel.js';
import { projectsFolderStep } from '../projects/projects-folder.js';
import { ToolsUnavailableNotice, useToolObservation } from './ToolsSetupPanel.js';
import { initialSetupStep, setupSteps as steps, unavailableTools, type SetupStep } from './setup-steps.js';

type Props = {
  onboarding: OnboardingController;
  closePrompt: boolean;
  resetKey: number;
  onRequestClose: () => void;
  onContinueClose: () => void;
  onDiscardClose: () => void;
  onSuppressed: () => void;
  onGoProjects: () => void;
  onDraftStateChange: (dirty: boolean, saving: boolean) => void;
  onAccessibleTitleChange: (title: string) => void;
};

export function InitialSetupDialog({
  onboarding, closePrompt, resetKey, onRequestClose, onContinueClose, onDiscardClose, onSuppressed, onGoProjects, onDraftStateChange, onAccessibleTitleChange,
}: Props) {
  const snapshot = onboarding.load.snapshot;
  const settings = snapshot?.settings ?? null;
  const view = settings?.onboarding ?? null;
  const hasSettings = settings !== null;
  const tools = useToolObservation();
  const missingTools = unavailableTools(tools.observation);
  const [activeStep, setActiveStep] = useState<SetupStep>('profiles');
  const [stepInitialized, setStepInitialized] = useState(false);
  const [profileFormOpen, setProfileFormOpen] = useState(false);
  const [profileType, setProfileType] = useState<ProfileType>('implementer');
  // The profile being edited; `null` while the form creates one for a role that has none.
  const [profileEditId, setProfileEditId] = useState<string | null>(null);
  const [profileDirty, setProfileDirty] = useState(false);
  const profileDirtyRef = useRef(false);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileFormKey, setProfileFormKey] = useState(0);
  const [profileReceipt, setProfileReceipt] = useState<{ role: ProfileType; edited: boolean; eventCursor: string | null } | null>(null);
  const [pendingStep, setPendingStep] = useState<SetupStep | null>(null);
  const [advanceAfterRoot, setAdvanceAfterRoot] = useState(false);
  const showExitPrompt = closePrompt || pendingStep !== null;
  const stepReturnFocusRef = useRef<HTMLElement | null>(null);
  const exitContinueRef = useRef<HTMLButtonElement | null>(null);
  const suppressionHandledRef = useRef<string | null>(null);
  const onDraftStateChangeRef = useRef(onDraftStateChange);
  onDraftStateChangeRef.current = onDraftStateChange;

  const firstIncomplete = view?.first_incomplete_step ?? null;
  // GitHub is not a wizard step: a missing link only blocks the conclusion (shown as a notice below).
  const githubMissing = firstIncomplete === 'github';
  const persistedRoot = settings?.settings.projects_root ?? null;
  const rootStep = settings ? projectsFolderStep(settings.projects_folder, persistedRoot) : null;
  const firstOpenStep = initialSetupStep(firstIncomplete, Boolean(rootStep?.confirmed));
  const serverStepIndex = firstIncomplete === null ? steps.length : steps.findIndex((step) => step.id === firstOpenStep);
  const completed = view?.completed_at_ms !== null && view?.completed_at_ms !== undefined;
  const profileCounts = settings?.profile_counts ?? { all: 0, implementer: 0, reviewer: 0, guide: 0 };
  const profileRows = settings ? profileSetupRows(settings) : [];
  const missingProfileType: ProfileType | null = profileRows.find(row => row.count === 0)?.role ?? null;
  const hasUnsaved = !completed && profileDirty;
  const saving = onboarding.busy || profileSaving;
  const blockedByUncertain = onboarding.operation.status === 'uncertain';
  const commandBlocked = saving || blockedByUncertain;

  useEffect(() => {
    onDraftStateChangeRef.current(hasUnsaved, saving);
  }, [hasUnsaved, saving]);

  useEffect(() => {
    if (!hasSettings || stepInitialized) return;
    setActiveStep(firstOpenStep);
    setStepInitialized(true);
  }, [firstOpenStep, hasSettings, stepInitialized]);

  useEffect(() => {
    if (stepInitialized) requestAnimationFrame(() => document.getElementById('onboarding-step-title')?.focus());
  }, [activeStep, stepInitialized]);

  useEffect(() => {
    if (onboarding.operation.status !== 'confirmed' || onboarding.operation.kind !== 'suppress') return;
    if (suppressionHandledRef.current === onboarding.operation.operationId) return;
    suppressionHandledRef.current = onboarding.operation.operationId;
    onSuppressed();
  }, [onSuppressed, onboarding.operation]);

  useEffect(() => {
    if (profileFormOpen) requestAnimationFrame(() => document.getElementById('profile-name')?.focus());
  }, [profileFormKey, profileFormOpen]);

  useEffect(() => {
    if (showExitPrompt) requestAnimationFrame(() => exitContinueRef.current?.focus());
  }, [showExitPrompt]);

  const lastResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (resetKey === lastResetKeyRef.current) return;
    lastResetKeyRef.current = resetKey;
    profileDirtyRef.current = false;
    setProfileDirty(false);
    setProfileSaving(false);
    setProfileFormOpen(false);
    setProfileFormKey((value) => value + 1);
    setPendingStep(null);
  }, [resetKey]);

  function isStepComplete(step: SetupStep): boolean {
    const index = steps.findIndex((item) => item.id === step);
    return completed || serverStepIndex > index;
  }

  function canVisitStep(step: SetupStep): boolean {
    return completed || steps.findIndex((item) => item.id === step) <= serverStepIndex;
  }

  function requestStep(step: SetupStep): void {
    if (step === activeStep || !canVisitStep(step) || saving) return;
    if (hasUnsaved) {
      stepReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPendingStep(step);
      return;
    }
    setActiveStep(step);
    setProfileFormOpen(false);
  }

  function continuePendingStep(): void {
    setPendingStep(null);
    requestAnimationFrame(() => stepReturnFocusRef.current?.focus());
  }

  function discardPendingStep(): void {
    const destination = pendingStep;
    resetDrafts();
    setPendingStep(null);
    if (destination) setActiveStep(destination);
  }

  function resetDrafts(): void {
    profileDirtyRef.current = false;
    setProfileDirty(false);
    setProfileFormOpen(false);
    setProfileFormKey((value) => value + 1);
  }

  function openProfileForm(nextType: ProfileType, editId: string | null): void {
    setProfileType(nextType);
    setProfileEditId(editId);
    setProfileReceipt(null);
    setProfileFormKey((value) => value + 1);
    setProfileFormOpen(true);
  }

  function profileSaved(eventCursor: string | null): void {
    setProfileReceipt({ role: profileType, edited: profileEditId !== null, eventCursor });
    setProfileDirty(false);
    profileDirtyRef.current = false;
    setProfileSaving(false);
    setProfileFormOpen(false);
    window.dispatchEvent(new Event('factory-controller-resync'));
    void onboarding.refresh();
    requestAnimationFrame(focusProfileStepHeading);
  }

  function focusProfileStepHeading(): void {
    document.getElementById('onboarding-step-title')?.focus();
  }

  function confirmRoot(): void {
    if (!settings || saving || blockedByUncertain) return;
    void onboarding.saveProjectsRoot(settings.projects_folder.container_path);
  }

  const canAdvanceRoot = Boolean(rootStep && !rootStep.blocked && rootStep.confirmed && firstIncomplete !== 'projects_root' && !blockedByUncertain);
  const canConfirmRoot = Boolean(rootStep && !rootStep.blocked && !blockedByUncertain && (!rootStep.confirmed || canAdvanceRoot));
  const completionReceiptPending = onboarding.operation.status === 'confirmed' && onboarding.operation.kind === 'complete' && !completed;
  const canComplete = Boolean(settings && firstIncomplete === null && profileSetupComplete(profileCounts) && !completed && !completionReceiptPending && !blockedByUncertain && missingTools.length === 0);
  // An edit does not change the counts, so only a creation waits for the refreshed list.
  const latestProfileReceipt = profileReceipt && (profileReceipt.edited || profileCounts[profileReceipt.role] > 0);
  const profileReceiptPending = profileReceipt !== null && !latestProfileReceipt;
  // The step title is already the heading of the step and its stepper card, so the dialog title does not repeat it.
  const accessibleTitle = showExitPrompt
    ? pendingStep ? 'Confirmar troca de etapa' : 'Confirmar saída da configuração inicial'
    : profileFormOpen ? `Criar perfil de ${profileType === 'implementer' ? 'Implementador' : 'Revisor'}`
      : completed ? 'Configuração inicial concluída' : 'Configuração inicial';

  useEffect(() => {
    onAccessibleTitleChange(accessibleTitle);
  }, [accessibleTitle, onAccessibleTitleChange]);

  // "Confirmar e continuar" saves first and moves on only once the controller confirmed the folder; a failed or uncertain save keeps the step.
  const operationStatus = onboarding.operation.status;
  useEffect(() => {
    if (!advanceAfterRoot) return;
    if (operationStatus === 'failed' || operationStatus === 'uncertain') { setAdvanceAfterRoot(false); return; }
    if (canAdvanceRoot && !saving) { setAdvanceAfterRoot(false); requestStep('profiles'); }
  });

  function confirmRootAndContinue(): void {
    if (rootStep?.confirmed) { requestStep('profiles'); return; }
    setAdvanceAfterRoot(true);
    confirmRoot();
  }

  function suppress(): void {
    if (saving || blockedByUncertain || hasUnsaved) return;
    void onboarding.suppress();
  }

  if (onboarding.load.loading && !settings) return <div className="onboarding-loading" role="status"><p>Consultando o progresso salvo…</p></div>;
  if (!settings) return <div className="onboarding-load-error" role="alert"><h3>Não foi possível abrir a configuração inicial</h3><p>{onboarding.load.error?.message ?? 'A configuração atual ainda não foi carregada.'}</p><div className="onboarding-step-actions"><button type="button" onClick={() => void onboarding.refresh()}>Tentar novamente</button><button type="button" onClick={onRequestClose}>Fechar</button></div></div>;
  if (!snapshot) return <div className="onboarding-load-error" role="alert"><h3>Não foi possível abrir a configuração inicial</h3><p>Consulte novamente a configuração do controlador.</p><button type="button" onClick={() => void onboarding.refresh()}>Tentar novamente</button></div>;

  if (completed) return <div className="onboarding-complete" role="status" aria-live="polite">
    <span className="onboarding-complete-mark" aria-hidden="true">✓</span>
    <h3>Tudo pronto</h3>
    <p>Tudo configurado. Você já pode cadastrar seus projetos.</p>
    <div className="dialog-actions"><button type="button" className="primary" onClick={onGoProjects}>Ir para Projetos</button></div>
  </div>;

  const currentStep = steps.find((step) => step.id === activeStep) ?? steps[0]!;
  const isFinalSetupState = firstIncomplete === null && canComplete;
  const operationMessage = operationFeedback(onboarding.operation);
  const operationBusy = saving;
  const profileFormShown = activeStep === 'profiles' && profileFormOpen;

  return <div className="initial-setup">
    <div className={`onboarding-content${showExitPrompt ? ' onboarding-content-blocked' : ''}`} aria-hidden={showExitPrompt}>
    <ol className="onboarding-stepper" aria-label="Etapas da configuração inicial">
      {steps.map((step, index) => {
        const active = activeStep === step.id;
        const stepEnabled = canVisitStep(step.id) && !operationBusy;
        return <li key={step.id}>
          <button type="button" className={active ? 'onboarding-step active' : 'onboarding-step'} aria-current={active ? 'step' : undefined} disabled={!stepEnabled} onClick={() => requestStep(step.id)}>
            <span className="onboarding-step-number" aria-hidden="true">{isStepComplete(step.id) ? '✓' : index + 1}</span>
            <span><b>{step.title}</b><small>{isStepComplete(step.id) ? 'Confirmada' : active ? 'Etapa atual' : 'Pendente'}</small></span>
          </button>
        </li>;
      })}
    </ol>
    <div className="onboarding-scroll-body">
    <section className="onboarding-step-content" aria-labelledby={profileFormShown ? undefined : 'onboarding-step-title'} aria-label={profileFormShown ? accessibleTitle : undefined}>
      {!profileFormShown && <div className="onboarding-step-heading"><span className="eyebrow">Etapa {steps.findIndex((step) => step.id === activeStep) + 1} de {steps.length}</span><h3 id="onboarding-step-title" tabIndex={-1}>{currentStep.title}</h3><p>{currentStep.description}</p></div>}
      {githubMissing && <div className="notice onboarding-error" role="alert"><b>GitHub não vinculado</b><p>Nenhuma conta GitHub está vinculada à fábrica. Vincule uma conta em Configuração antes de concluir a configuração inicial.</p></div>}
      <ToolsUnavailableNotice observation={tools.observation} />
      {activeStep === 'projects_root' && <>
        <ProjectsFolderPanel
          folder={settings.projects_folder}
          persistedRoot={persistedRoot}
          onConfirm={confirmRoot}
          onRecheck={() => void onboarding.refresh()}
          saveError={onboarding.operation.status === 'failed' && onboarding.operation.kind === 'projects-root' ? { message: onboarding.operation.message, requestId: onboarding.operation.requestId } : null}
          disabled={commandBlocked}
          showConfirm={false}
        />
      </>}
      {activeStep === 'profiles' && <>
        {!profileFormShown && <div className="onboarding-profile-progress">
          {profileRows.map(({ role, label, count, profile }) => <article key={role} className={`onboarding-profile-card${count > 0 ? ' complete' : ''}`}>
            <span className="onboarding-profile-icon" aria-hidden="true">{profileRoleSymbols[role]}</span>
            <div><b>{label}</b><p>{profile ? `${profile.name} · ${profile.model}${profile.effort ? ` · esforço ${profile.effort}` : ''}` : count > 0 ? `${count} perfil(is) disponível(is)` : 'Ainda não há perfil deste tipo.'}</p></div>
            <span className={`pill ${count > 0 ? '' : 'warn'}`}>{count > 0 ? 'Confirmado' : 'Pendente'}</span>
            <button type="button" onClick={() => openProfileForm(role, profile?.id ?? null)} disabled={commandBlocked || profileReceiptPending}>{profile ? 'Escolher modelo e esforço' : `Criar perfil de ${label}`}</button>
          </article>)}
        </div>}
        {profileReceipt && <div className="save-success" role="status"><p>Perfil de {profileRoleLabels[profileReceipt.role]} salvo com sucesso.{!latestProfileReceipt && ' Consultando os perfis atualizados…'}</p>{profileReceiptPending && <button type="button" onClick={() => void onboarding.refresh()}>Atualizar perfis</button>}</div>}
        {profileFormOpen && <ProfileForm
          key={`${profileFormKey}:${profileType}`}
          projectId={null}
          profileId={profileEditId}
          initialProfileType={profileType}
          lockInitialProfileType
          onClose={() => {
            if (profileDirtyRef.current) onRequestClose();
            else {
              setProfileFormOpen(false);
              requestAnimationFrame(focusProfileStepHeading);
            }
          }}
          onSavingChange={setProfileSaving}
          onDirtyChange={(dirty) => { profileDirtyRef.current = dirty; setProfileDirty(dirty); }}
          onSaved={(eventCursor) => profileSaved(eventCursor)}
        />}
        {!profileFormOpen && missingProfileType && <div className="onboarding-profile-create">
          <p>A fábrica cria os perfis ao conectar a IA. Se algum papel ficou sem perfil, crie-o aqui para poder concluir.</p>
        </div>}
      </>}
    </section>


    {operationMessage && <div className={onboarding.operation.status === 'failed' ? 'notice onboarding-error' : 'notice onboarding-status'} role={onboarding.operation.status === 'failed' ? 'alert' : 'status'}><p>{operationMessage}</p></div>}
    {completionReceiptPending && <button type="button" onClick={() => void onboarding.refresh()} disabled={onboarding.load.refreshing}>Atualizar confirmação</button>}
    {onboarding.operation.status === 'uncertain' && <UncertainOperationFeedback operation={onboarding.operation} onRecover={onboarding.recover} />}
    {onboarding.load.error && settings && <div className="notice onboarding-read-error" role="alert"><p>A consulta mais recente falhou; os dados exibidos continuam sendo da última leitura confirmada. {onboarding.load.error.message}</p><button type="button" onClick={() => void onboarding.refresh()} disabled={onboarding.load.refreshing}>Tentar atualizar</button></div>}

    {onboarding.operation.status === 'failed' && onboarding.operation.kind === 'suppress' && <div className="error" role="alert"><p>Não foi possível salvar a preferência. {onboarding.operation.message}</p></div>}
    </div>
    <div className="onboarding-footer dialog-actions">
      {hasUnsaved && <small className="muted onboarding-footer-hint">Salve ou descarte as alterações antes de ocultar este assistente.</small>}
      {activeStep === 'profiles' && isFinalSetupState && !hasUnsaved && <small className="muted onboarding-footer-hint">Ao concluir, a automação global fica ligada: projetos com automação habilitada passam a iniciar sozinhos as issues em Ready. Dá para pausá-la na fila.</small>}
      <div className="onboarding-footer-secondary">
        <button type="button" onClick={onRequestClose} disabled={saving}>Fechar por enquanto</button>
        <button type="button" className="quiet-button" onClick={suppress} disabled={operationBusy || hasUnsaved}>Não exibir novamente</button>
      </div>
      <div className="onboarding-step-actions">
        {activeStep === 'profiles' && <button type="button" onClick={() => requestStep('projects_root')} disabled={!canVisitStep('projects_root') || operationBusy}>Voltar</button>}
        {activeStep === 'projects_root' && <button type="button" className="primary" onClick={confirmRootAndContinue} disabled={!canConfirmRoot || operationBusy}>Confirmar e continuar</button>}
        {activeStep === 'profiles' && isFinalSetupState && <button type="button" className="primary" onClick={() => void onboarding.complete()} disabled={!canComplete || operationBusy}>Concluir configuração</button>}
      </div>
    </div>
    </div>
    {showExitPrompt && <div className="onboarding-prompt-layer"><section className="onboarding-exit-prompt" role="alert" aria-labelledby="onboarding-exit-title" aria-describedby="onboarding-exit-description">
      <span className="eyebrow">Configuração inicial</span>
      <h3 id="onboarding-exit-title">Há alterações ainda não salvas</h3>
      <p id="onboarding-exit-description">Continuar mantém o formulário, a etapa e os valores digitados. Descartar remove somente as edições locais; as etapas já confirmadas continuam salvas.</p>
      {closePrompt
        ? <div className="onboarding-exit-actions"><button ref={exitContinueRef} type="button" onClick={onContinueClose}>Continuar configurando</button><button type="button" className="danger-button" onClick={onDiscardClose}>Descartar alterações</button></div>
        : <div className="onboarding-exit-actions"><button ref={exitContinueRef} type="button" onClick={continuePendingStep}>Continuar configurando</button><button type="button" className="danger-button" onClick={discardPendingStep}>Descartar alterações</button></div>}
    </section></div>}
  </div>;
}

function operationFeedback(operation: OnboardingController['operation']): string | null {
  if (operation.status === 'saving') return operation.kind === 'projects-root' ? 'Validando e salvando a pasta…' : operation.kind === 'complete' ? 'Confirmando a conclusão no controlador…' : 'Salvando a preferência de abertura…';
  if (operation.status === 'failed') return operation.kind === 'complete' ? operation.message : null;
  if (operation.status === 'confirmed' && operation.kind === 'complete') return operation.receipt ? 'O recibo de conclusão foi confirmado. Consultando o marco salvo…' : null;
  if (operation.status === 'confirmed' && operation.kind === 'suppress') return 'A preferência para não reexibir foi salva.';
  return null;
}

function UncertainOperationFeedback({ operation, onRecover }: {
  operation: Extract<OnboardingController['operation'], { status: 'uncertain' }>;
  onRecover: (resend?: boolean) => Promise<void>;
}) {
  return <div className="notice onboarding-uncertain" role="alert">
    <b>Operação sem confirmação</b>
    <p>{operation.message}</p>

    <div className="row"><button type="button" onClick={() => void onRecover()} disabled={operation.status !== 'uncertain'}>Consultar resultado</button>{operation.canResend && <button type="button" onClick={() => void onRecover(true)}>Reapresentar a mesma operação</button>}</div>
    {operation.recoveryError && <p>{operation.recoveryError}</p>}
  </div>;
}
