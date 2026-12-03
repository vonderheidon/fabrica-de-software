import { useCallback, useEffect, useRef, useState } from 'react';
import type { GitHubLoginView } from '#contracts';
import { HttpError, requestJson } from '../../api/http.js';

export type GitHubLoginController = {
  /** `null` while the controller offers no login (not read yet, or no gh configuration on this host). */
  login: GitHubLoginView | null;
  busy: boolean;
  /** Set when the code could not be copied or the portal could not be taken to the device page: the operator finishes by hand. */
  manualStep: string | null;
  /** The one-time code reached the clipboard (`null` before an attempt to copy it, after a reload for instance). */
  copied: boolean | null;
  error: string | null;
  start: () => Promise<void>;
  /** Takes the portal to github.com/login/device once the operator has seen the code. */
  openDevicePage: () => Promise<void>;
};

const pollMs = 2000;
const messages: Record<NonNullable<GitHubLoginView['error_code']>, string> = {
  GITHUB_LOGIN_FAILED: 'O login do GitHub terminou com erro ou foi recusado.',
  GITHUB_LOGIN_CODE_TIMEOUT: 'O GitHub CLI não informou o código a tempo.',
  GITHUB_LOGIN_TOKEN_ENVIRONMENT: 'GH_TOKEN ou GITHUB_TOKEN está definido no contêiner e impede o login. Remova a variável e recrie o contêiner.',
  GITHUB_LOGIN_UNAVAILABLE: 'O GitHub CLI não pôde ser iniciado.',
};
export const loginFailureMessage = (code: GitHubLoginView['error_code']): string => messages[code ?? 'GITHUB_LOGIN_FAILED'];

/**
 * Login of the GitHub CLI from the panel. Starting shows and copies the one-time code; the portal goes to github.com/login/device
 * only when the operator asks, so the code is seen first. The controller brings the portal back to the panel when gh ends, and
 * the panel reads the outcome from the controller.
 */
export function useGitHubLogin(input: { onSucceeded: () => void }): GitHubLoginController {
  const [login, setLogin] = useState<GitHubLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [manualStep, setManualStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const succeeded = useRef(input.onSucceeded);
  succeeded.current = input.onSucceeded;
  const previous = useRef<GitHubLoginView['state'] | null>(null);

  const observe = useCallback((view: GitHubLoginView) => {
    // A panel that comes back after the login ended sees `succeeded` as its first observation: it is news as well.
    const wasRunning = previous.current === null || previous.current === 'waiting_authorization' || previous.current === 'awaiting_code';
    previous.current = view.state;
    setLogin(view);
    if (view.state === 'succeeded' && wasRunning) succeeded.current();
  }, []);

  useEffect(() => {
    let alive = true;
    requestJson<GitHubLoginView>('/api/v1/github/login').then(view => { if (alive) observe(view); }, () => undefined);
    return () => { alive = false; };
  }, [observe]);

  const waiting = login?.state === 'waiting_authorization' || login?.state === 'awaiting_code';
  useEffect(() => {
    if (!waiting) return undefined;
    let alive = true;
    const timer = setInterval(() => {
      requestJson<GitHubLoginView>('/api/v1/github/login').then(view => { if (alive) observe(view); }, () => undefined);
    }, pollMs);
    return () => { alive = false; clearInterval(timer); };
  }, [waiting, observe]);

  const start = useCallback(async () => {
    setBusy(true); setError(null); setManualStep(null); setCopied(null);
    try {
      const view = await requestJson<GitHubLoginView>('/api/v1/github/login', { method: 'POST', body: '{}' });
      observe(view);
      if (view.state !== 'waiting_authorization' || !view.code) return;
      try { await navigator.clipboard.writeText(view.code); setCopied(true); }
      catch { setCopied(false); }
    } catch (failure) {
      setError(failure instanceof HttpError ? failure.message : 'Não foi possível iniciar o login do GitHub.');
    } finally { setBusy(false); }
  }, [observe]);

  const openDevicePage = useCallback(async () => {
    const view = login;
    if (!view || view.state !== 'waiting_authorization' || !view.code) return;
    setBusy(true); setError(null); setManualStep(null);
    try { observe(await requestJson<GitHubLoginView>('/api/v1/github/login/device-page', { method: 'POST', body: '{}' })); }
    catch { setManualStep(`Abra ${view.verification_uri ?? 'github.com/login/device'} e digite o código ${view.code}.`); }
    finally { setBusy(false); }
  }, [login, observe]);

  return { login, busy, manualStep, copied, error, start, openDevicePage };
}
