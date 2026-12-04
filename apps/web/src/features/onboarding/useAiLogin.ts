import { useCallback, useEffect, useState } from 'react';
import type { AiApiKeyView, AiLoginProvider, AiLoginView } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';

export type AiLoginController = {
  /** `null` while the controller offers no login (not read yet, or it runs outside the container image). */
  login: AiLoginView | null;
  busy: boolean;
  /** Set when the portal could not be taken to the provider: the student finishes with the address of the browser. */
  manualStep: string | null;
  error: string | null;
  /** Runs `omp login`; the portal goes to the provider. */
  start: (provider: AiLoginProvider) => Promise<void>;
  /** Sends one line to `omp login`: the address of the browser or the authorization code. */
  paste: (text: string) => Promise<boolean>;
  /** The AI connected by API key in this session (what the last successful save returned), or `null`. */
  apiKeySaved: AiApiKeyView | null;
  /** Stores the key through OMP's own credential path: no login process, no portal, no time window. Returns whether it was saved. */
  saveApiKey: (provider: AiLoginProvider, key: string) => Promise<boolean>;
  /** OMP was still starting when the portal was to leave: the panel offers to take it to the provider again. */
  portalRetry: boolean;
  openPortal: () => Promise<void>;
};

const pollMs = 2000;

/**
 * Login of the AI subscription from the panel. Starting runs `omp login` in the controller and takes this portal to the provider;
 * the controller brings the portal back here when the login succeeds, fails or expires, and the panel reads the outcome.
 */
export function useAiLogin(): AiLoginController {
  const [login, setLogin] = useState<AiLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [manualStep, setManualStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [portalRetry, setPortalRetry] = useState(false);
  const [apiKeySaved, setApiKeySaved] = useState<AiApiKeyView | null>(null);

  useEffect(() => {
    let alive = true;
    requestJson<AiLoginView>('/api/v1/ai-login').then(view => { if (alive) setLogin(view); }, () => undefined);
    return () => { alive = false; };
  }, []);

  const running = login?.state === 'running';
  // The instruction to open the launch address only makes sense while the login runs.
  useEffect(() => { if (!running) setManualStep(null); }, [running]);
  useEffect(() => {
    if (!running) return undefined;
    let alive = true;
    const timer = setInterval(() => {
      requestJson<AiLoginView>('/api/v1/ai-login').then(view => { if (alive) setLogin(view); }, () => undefined);
    }, pollMs);
    return () => { alive = false; clearInterval(timer); };
  }, [running]);

  /** Takes the portal to the provider. A login still starting is retried from the panel; any other refusal leaves the manual path. */
  const takePortal = useCallback(async (launchUrl: string | null) => {
    setPortalRetry(false);
    try { setLogin(await requestJson<AiLoginView>('/api/v1/ai-login/portal', { method: 'POST', body: '{}' })); }
    catch (failure) {
      if (failure instanceof HttpError && failure.code === 'AI_LOGIN_NOT_READY') { setPortalRetry(true); setError(`${failure.message} ${failure.recovery ?? ''}`.trim()); return; }
      setManualStep(`Abra ${launchUrl ?? 'o endereço do login'} no navegador e cole aqui o endereço em que ele terminar.`);
      if (!(failure instanceof HttpError)) throw failure;
    }
  }, []);

  const start = useCallback(async (provider: AiLoginProvider) => {
    setBusy(true); setError(null); setManualStep(null); setPortalRetry(false);
    try {
      const view = await requestJson<AiLoginView>('/api/v1/ai-login', { method: 'POST', body: JSON.stringify({ provider }) });
      setLogin(view);
      if (view.state !== 'running') return;
      await takePortal(view.launch_url);
    } catch (failure) {
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível iniciar o login da IA.');
    } finally { setBusy(false); }
  }, [takePortal]);

  const openPortal = useCallback(async () => {
    setBusy(true); setError(null); setManualStep(null);
    try { await takePortal(login?.launch_url ?? null); }
    catch { setError('Não foi possível abrir o login no portal.'); }
    finally { setBusy(false); }
  }, [takePortal, login?.launch_url]);

  const paste = useCallback(async (text: string) => {
    setBusy(true); setError(null);
    try {
      setLogin(await requestJson<AiLoginView>('/api/v1/ai-login/paste', { method: 'POST', body: JSON.stringify({ text }) }));
      return true;
    } catch (failure) {
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível enviar o texto colado.');
      return false;
    } finally { setBusy(false); }
  }, []);

  const saveApiKey = useCallback(async (provider: AiLoginProvider, key: string) => {
    setBusy(true); setError(null); setApiKeySaved(null);
    try {
      setApiKeySaved(await requestJson<AiApiKeyView>('/api/v1/ai-login/api-key', { method: 'POST', body: JSON.stringify({ provider, key }) }));
      // The saved key changes the connected account the panel shows; the controller is the one that knows it.
      requestJson<AiLoginView>('/api/v1/ai-login').then(setLogin, () => undefined);
      return true;
    } catch (failure) {
      setError(failure instanceof HttpError ? `${failure.message} ${failure.recovery ?? ''}`.trim() : 'Não foi possível salvar a chave de API.');
      return false;
    } finally { setBusy(false); }
  }, []);

  return { login, busy, manualStep, error, apiKeySaved, saveApiKey, start, paste, portalRetry: portalRetry && running, openPortal };
}
