import { CustomSelect } from '../../app/CustomSelect.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccountStatusLine } from '../../app/AccountStatusLine.js';
import type { GitHubSetupOptions, SettingsView } from '#contracts';
import type { GitHubSettingsOperation, GitHubSetupController } from './useGitHubSetup.js';
import { FieldHelp } from './FieldHelp.js';
import { OperatorDiagnosticCard } from '../../app/OperatorSupport.js';
import { loginFailureMessage, useGitHubLogin, type GitHubLoginController } from './useGitHubLogin.js';

export function GitHubSetupPanel({ settings, settingsEtag, setup, disabled = false, conditions, compactHeading = false, summaryLine = false }: {
  compactHeading?: boolean;
  /** Mostra só a linha "GitHub: @conta ✓" com "Trocar conta"; os controles completos abrem por essa ação (ou já abertos sem conta vinculada). */
  summaryLine?: boolean;
  conditions?: ReactNode;
  settings: SettingsView;
  settingsEtag: string;
  setup: GitHubSetupController;
  disabled?: boolean;
}) {
  const options = setup.verification.data;
  const verificationReady = setup.verification.status === 'ready';
  const verificationError = setup.verification.status === 'error' ? setup.verification.error : null;
  const verificationStale = options !== null && (setup.verification.status !== 'ready' || setup.verification.settingsEtag !== settingsEtag);
  const checking = setup.verification.status === 'idle' || setup.verification.status === 'checking';
  const linkedAccount = options?.linked_account?.id === settings.settings.account_id ? options?.linked_account : null;
  const linkedLogin = linkedAccount ? `@${linkedAccount.login}` : !settings.settings.account_id ? 'Nenhuma conta vinculada' : checking ? 'Consultando conta…' : 'Vínculo salvo; consulta não confirmada';
  const accountMismatch = Boolean(options?.linked_account && options.observed_account && options.linked_account.id !== options.observed_account.id);
  const settingsMismatch = options !== null && (options.linked_account?.id ?? null) !== settings.settings.account_id;
  const operationBusy = setup.accountOperation.status === 'saving' || disabled;
  const bindingPending = setup.accountOperation.status === 'uncertain' || setup.accountOperation.status === 'saving';
  // A login that ends with no linked account links the only eligible one; with several (or none) the operator chooses below.
  const autoBind = useRef(false);
  const githubLogin = useGitHubLogin({ onSucceeded: () => { autoBind.current = settings.settings.account_id === null; void setup.verify(); } });
  const soleEligible = setup.eligibleAccounts.length === 1 ? setup.eligibleAccounts[0]!.login : null;
  useEffect(() => {
    if (!autoBind.current || setup.verification.status === 'checking' || setup.verification.status === 'idle') return;
    // Only the verification started by this login decides: a failed one ends the automatic link.
    autoBind.current = false;
    if (setup.verification.status !== 'ready' || !setup.observationCurrent) return;
    if (soleEligible !== null && setup.bindingAction === 'bind' && setup.selectedLogin === soleEligible) void setup.bindSelectedAccount();
  }, [setup, soleEligible]);
  const [expanded, setExpanded] = useState(false);
  const noAccount = settings.settings.account_id === null;
  const open = !summaryLine || expanded || noAccount;
  const accountActionLabel = setup.bindingAction === 'bind' || settings.settings.account_id === null ? 'Vincular conta' : 'Trocar conta';

  return <section className={`card form-section github-setup-panel${compactHeading ? ' github-setup-compact' : ''}`} aria-labelledby={compactHeading ? 'onboarding-step-title' : 'github-setup-title'}>
    {summaryLine
      ? <AccountStatusLine label="GitHub" value={linkedLogin} ok={Boolean(linkedAccount)} switchLabel="Trocar conta" expanded={open} controlsId="github-account-controls"
        {...(noAccount ? {} : { onToggle: () => setExpanded(value => !value) })} disabled={disabled}
        onRefresh={() => void setup.verify()} refreshing={setup.verification.status === 'checking'} />
      : <div className={compactHeading ? 'github-verification-action' : 'panel-title line'}>
        {!compactHeading && <div><h2 id="github-setup-title">Conta GitHub</h2></div>}
        <button type="button" onClick={() => void setup.verify()} disabled={disabled || setup.verification.status === 'checking'} aria-busy={setup.verification.status === 'checking'}>
          {setup.verification.status === 'checking' ? 'Verificando…' : 'Verificar status'}
        </button>
      </div>}

    {verificationError && <div className="notice" role="alert"><b>Status do GitHub não confirmado</b><p>{verificationError.message}</p><p>A falha desta consulta não altera nem apaga o resultado de uma gravação.</p></div>}
    {verificationStale && <div className="notice" role="status"><b>Observação anterior à configuração atual</b><p>Atualize a configuração e verifique o status novamente antes de vincular ou trocar a conta.</p></div>}

    {!summaryLine && <div className="github-account-summary github-factory-account" aria-live="polite">
      <div><span className="eyebrow">Vinculada à fábrica</span><strong>{linkedLogin}</strong></div>
    </div>}
    {conditions}
    {open && <div id="github-account-controls" className="account-status-body"><GitHubLoginAction login={githubLogin} disabled={disabled} /></div>}
    {accountMismatch && <div className="notice" role="alert">
      <b>Conta ativa diferente da vinculada</b>
      <p>A fábrica está vinculada a <strong>@{options?.linked_account?.login}</strong>, enquanto o GitHub CLI observa <strong>@{options?.observed_account?.login}</strong>. Verificar status atualiza somente a observação; a troca é uma ação separada.</p>
    </div>}
    {settingsMismatch && !verificationStale && <div className="notice" role="alert"><b>A configuração mudou durante a consulta</b><p>Releia a configuração e verifique o status antes de vincular uma conta.</p></div>}

    {options && <>
      {options.retry_at_ms !== null && <p className="notice" role="status">A próxima consulta GitHub está prevista para {new Date(options.retry_at_ms).toLocaleString('pt-BR')}.</p>}

      {open && setup.eligibleAccounts.length > 0 && <div className="form-grid github-binding-controls">
        <div className="form-field"><label htmlFor="github-eligible-login">Conta elegível</label>
          <CustomSelect id="github-eligible-login" value={setup.selectedLogin} aria-describedby="github-eligible-login-help" onChange={(event) => setup.setSelectedLogin(event.currentTarget.value)} disabled={!setup.observationCurrent || operationBusy || bindingPending}>
            <option value="">Selecione pelo login</option>
            {setup.eligibleAccounts.map((account) => <option key={account.id} value={account.login}>@{account.login}</option>)}
          </CustomSelect>
          <FieldHelp id="github-eligible-login-help" label="Conta elegível" />
        </div>
        <div className="form-field github-binding-action">
          <span>Vínculo com a fábrica</span>
          <button type="button" className="primary" onClick={() => void setup.bindSelectedAccount()} disabled={!setup.bindingAction || !setup.observationCurrent || operationBusy || bindingPending}>
            {setup.accountOperation.status === 'saving' ? 'Salvando vínculo…' : accountActionLabel}
          </button>
        </div>
      </div>}
      {open && setup.eligibleAccounts.length === 0 && verificationReady && (options.retry_at_ms !== null
        ? <p className="empty">A conta não pôde ser confirmada agora: o GitHub limitou as consultas temporariamente. Tente de novo após o horário previsto.</p>
        : <p className="empty">Nenhuma conta ativa, válida e confirmada está disponível para vínculo.</p>)}

      {open && <GitHubDiagnostics options={options} />}
    </>}

    <GitHubOperationFeedback operation={setup.accountOperation} onConsult={() => void setup.recoverAccountOperation()} />
  </section>;
}

export function GitHubDiagnostics({ options }: { options: GitHubSetupOptions }) {
  const diagnostics = [...new Map([...options.executable.diagnostics, ...options.diagnostics]
    .map((item) => [JSON.stringify([item.code, item.message, item.recovery]), item])).values()];
  const searchCodes = new Set(['GH_CANDIDATE_NOT_FOUND', 'GH_CANDIDATE_INVALID', 'GH_CANDIDATE_PATH_INVALID']);
  const actionable = diagnostics.filter((item) => !searchCodes.has(item.code));
  if (diagnostics.length === 0) return null;
  return <div className="github-diagnostics" aria-label="Diagnóstico do GitHub">
    {actionable.map((item, index) => <OperatorDiagnosticCard key={`${item.code}-${index}`} code={item.code} state="unavailable" cause={item.message} recovery={item.recovery} />)}
  </div>;
}

function GitHubOperationFeedback({ operation, onConsult }: { operation: GitHubSettingsOperation; onConsult: () => void }) {
  if (operation.status === 'idle' || operation.status === 'saving') return null;
  if (operation.status === 'confirmed') return <div className="save-success" role="status">
    <p>{operation.message}</p>
    {operation.warnings.map((warning, index) => <p key={`${warning.code}-${index}`}>{warning.message}</p>)}
  </div>;
  if (operation.status === 'uncertain') return <div className="notice" role="alert">
    <b>Vínculo sem confirmação</b>
    <p>{operation.message}</p>
    {operation.targetLogin && <p>Conta selecionada para a operação original: @{operation.targetLogin}</p>}

    <button type="button" onClick={onConsult}>Consultar operação original</button>
    {operation.recoveryError && <p role="alert">{operation.recoveryError}</p>}
  </div>;
  return <div className="notice" role="alert">
    <b>Vínculo não salvo</b>
    <p>{operation.message}</p>
    {operation.recovery && <p>{operation.recovery}</p>}

    {operation.activeAttemptId && <p><a href={attemptDetailHref(operation.activeAttemptId)}>Abrir a tentativa ativa que bloqueou a troca</a></p>}
  </div>;
}

function attemptDetailHref(attemptId: string): string {
  const params = new URLSearchParams({ attemptId, dialog: 'detail' });
  return `#principal/tentativas?${params.toString()}`;
}

function GitHubLoginAction({ login, disabled }: { login: GitHubLoginController; disabled: boolean }) {
  const view = login.login;
  if (!view) return null;
  const running = view.state === 'awaiting_code' || view.state === 'waiting_authorization';
  const retry = view.state === 'failed';
  return <div className="github-login" aria-live="polite">
    <button type="button" onClick={() => void login.start()} disabled={disabled || login.busy || running} aria-busy={login.busy}>
      {running || login.busy ? 'Conectando ao GitHub…' : retry ? 'Tentar de novo' : 'Conectar ao GitHub'}
    </button>
    {view.state === 'waiting_authorization' && view.code && <div className="notice github-login-code" role="status">
      <p>Código de autorização: <strong>{view.code}</strong></p>
      <p>{login.copied === true ? 'Código copiado. ' : login.copied === false ? 'Não foi possível copiar o código; anote-o. ' : ''}
        {view.portal_opened ? 'Cole o código na página do GitHub aberta no portal.' : 'Clique em Ir para o GitHub e cole o código na página.'}</p>
      {!view.portal_opened && <button type="button" className="primary" onClick={() => void login.openDevicePage()} disabled={disabled || login.busy}>Ir para o GitHub</button>}
    </div>}
    {login.manualStep && <p className="notice" role="status">{login.manualStep}</p>}
    {view.state === 'succeeded' && <p className="save-success" role="status">Conta conectada ao GitHub.</p>}
    {retry && <div className="notice" role="alert"><b>Login do GitHub não concluído</b><p>{loginFailureMessage(view.error_code)}</p></div>}
    {login.error && <p className="notice" role="alert">{login.error}</p>}
  </div>;
}
