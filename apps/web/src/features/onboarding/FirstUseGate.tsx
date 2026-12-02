import type { FirstUseStep, FirstUseView } from '#contracts';
import { GitHubSetupPanel } from '../projects/GitHubSetupPanel.js';
import { useGitHubSetup } from '../projects/useGitHubSetup.js';
import { AiLoginPanel } from './AiLoginPanel.js';
import type { FirstUseController } from './useFirstUse.js';
import type { OnboardingController } from './useOnboarding.js';

const steps: readonly { id: FirstUseStep; title: string; description: string }[] = [
  { id: 'github', title: 'Conectar GitHub', description: 'Entre com a sua conta do GitHub e vincule-a à fábrica.' },
  { id: 'ai', title: 'Conectar a IA', description: 'Entre com a sua assinatura do Claude ou do ChatGPT.' },
];

/** The areas of the panel that stay closed until both logins are done. */
export const blockedAreas = 'Principal, Projetos, Perfis, Fila Ready, Tentativas, Registros e Configuração';

function stepState(view: FirstUseView, step: FirstUseStep): 'done' | 'current' | 'pending' {
  return (step === 'github' ? view.github_linked : view.ai_connected) ? 'done' : view.step === step ? 'current' : 'pending';
}

/**
 * First-use assistant: takes the place of the panel until the GitHub account is linked and the AI is connected.
 * The step comes from the controller, so a reload, a new session or a restarted container lands on the right one.
 */
export function FirstUseGate({ view, firstUse, onboarding }: { view: FirstUseView; firstUse: FirstUseController; onboarding: OnboardingController }) {
  const current = steps.find(step => step.id === view.step) ?? steps[0]!;
  const settings = onboarding.load.snapshot;
  return <section className="first-use" aria-labelledby="first-use-title">
    <div className="first-use-heading">
      <span className="eyebrow">Primeiro uso</span>
      <h2 id="first-use-title">Conecte suas contas para começar</h2>
      <p>A fábrica precisa da sua conta do GitHub e da sua conta de IA antes de abrir o resto do painel. Se você recarregar esta página ou reiniciar o contêiner, o assistente continua da etapa em que parou.</p>
    </div>
    <ol className="onboarding-stepper first-use-stepper" aria-label="Etapas do primeiro uso">
      {steps.map((step, index) => {
        const state = stepState(view, step.id);
        return <li key={step.id}>
          <div className={state === 'current' ? 'onboarding-step active' : 'onboarding-step'} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="onboarding-step-number" aria-hidden="true">{state === 'done' ? '✓' : index + 1}</span>
            <span><b>{step.title}</b><small>{state === 'done' ? 'Concluída' : state === 'current' ? 'Etapa atual' : 'Pendente'}</small></span>
          </div>
        </li>;
      })}
    </ol>
    <div className="first-use-step" aria-live="polite">
      <h3 id="onboarding-step-title">{current.title}</h3>
      <p>{current.description}</p>
      {view.step === 'github' && (settings
        ? <GitHubStep onboarding={onboarding} firstUse={firstUse} />
        : onboarding.load.error
          ? <div className="notice" role="alert"><p>{onboarding.load.error.message}</p><button type="button" onClick={() => void onboarding.refresh()}>Tentar novamente</button></div>
          : <p className="muted" role="status">Consultando a configuração…</p>)}
      {view.step === 'ai' && <AiLoginPanel />}
    </div>
    <div className="notice first-use-blocked" role="note">
      <b>Áreas bloqueadas por enquanto</b>
      <p>{blockedAreas} ficam bloqueadas até a conta do GitHub estar vinculada e a IA conectada. Depois disso este assistente não aparece mais.</p>
    </div>
  </section>;
}

function GitHubStep({ onboarding, firstUse }: { onboarding: OnboardingController; firstUse: FirstUseController }) {
  const snapshot = onboarding.load.snapshot!;
  const setup = useGitHubSetup({
    enabled: true,
    settings: snapshot.settings,
    etag: snapshot.etag,
    onSettingsSaved: () => { void onboarding.refresh(); void firstUse.refresh(); },
  });
  return <GitHubSetupPanel compactHeading settings={snapshot.settings} settingsEtag={snapshot.etag} setup={setup} />;
}

/** Shown until the controller answers: nothing is open yet, and a failed read keeps it closed. */
export function FirstUseLoading({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  return error
    ? <div className="onboarding-load-error" role="alert"><h3>Não foi possível abrir o painel</h3><p>{error}</p><button type="button" onClick={onRetry}>Tentar novamente</button></div>
    : <div className="onboarding-loading" role="status"><p>Consultando o primeiro uso…</p></div>;
}
