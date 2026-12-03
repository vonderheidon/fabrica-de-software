import { useState } from 'react';
import type { AiLoginProvider } from '#contracts';
import { useAiLogin, type AiLoginController } from './useAiLogin.js';

const names: Record<AiLoginProvider, string> = { claude: 'Claude', chatgpt: 'ChatGPT' };

/** Conta de IA: assinatura do Claude ou do ChatGPT conectada pelo portal; a chave de API fica como opção secundária. */
export function AiLoginPanel({ disabled = false }: { disabled?: boolean }) {
  const login = useAiLogin();
  return <AiLoginCard controller={login} disabled={disabled} />;
}

function AiLoginCard({ controller, disabled }: { controller: AiLoginController; disabled: boolean }) {
  const [address, setAddress] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyProvider, setKeyProvider] = useState<AiLoginProvider>('claude');
  const view = controller.login;
  if (!view) return null;
  const running = view.state === 'running';
  const retry = view.state === 'failed' || view.state === 'expired';
  const blocked = disabled || controller.busy;
  const send = async (text: string, clear: () => void) => { if (text.trim() !== '' && await controller.paste(text.trim())) clear(); };

  return <section className="card form-section ai-login" aria-label="Conta de IA" aria-live="polite">
    <div className="settings-section-heading"><div><span className="eyebrow">Conta de IA</span><h3>Claude ou ChatGPT</h3></div></div>
    <p>Conecte a sua assinatura. O portal vai até o provedor e volta sozinho para este painel quando o login terminar.</p>
    <div className="ai-login-providers">
      {(Object.keys(names) as AiLoginProvider[]).map(provider => <button key={provider} type="button" onClick={() => void controller.start(provider)} disabled={blocked || running}
        aria-busy={controller.busy}>
        {running && view.provider === provider ? `Conectando ao ${names[provider]}…` : retry && view.provider === provider ? `Tentar de novo (${names[provider]})` : `Conectar ${names[provider]}`}
      </button>)}
    </div>
    {running && <p className="notice" role="status">Aguardando o login{view.provider ? ` do ${names[view.provider]}` : ''}. A janela dura 5 minutos.</p>}
    {controller.portalRetry && <button type="button" onClick={() => void controller.openPortal()} disabled={blocked}>Abrir o login no portal</button>}
    {controller.manualStep && <p className="notice" role="status">{controller.manualStep}</p>}
    {view.state === 'succeeded' && <p className="save-success" role="status">Conta de IA conectada{view.provider ? ` (${names[view.provider]})` : ''}.</p>}
    {view.state === 'expired' && <div className="notice" role="alert"><b>Login da IA expirou</b><p>A janela de 5 minutos terminou antes de o login ser concluído. Use "Tentar de novo".</p></div>}
    {view.state === 'failed' && <div className="notice" role="alert"><b>Login da IA não concluído</b>
      <p>{view.error_code === 'AI_LOGIN_UNAVAILABLE' ? 'O OMP não pôde ser iniciado.' : 'O login terminou com erro ou foi recusado.'} Use "Tentar de novo".</p></div>}
    {running && <>
      {!view.relay_active && <p className="muted">O retorno automático não está disponível agora (porta ocupada ou rede do computador). Termine o login no provedor e cole abaixo o endereço em que o navegador parou.</p>}
      <div className="form-field">
        <label htmlFor="ai-login-address">Colar endereço</label>
        <input id="ai-login-address" type="text" autoComplete="off" spellCheck={false} value={address} onChange={event => setAddress(event.currentTarget.value)}
          placeholder="http://localhost:…/callback?code=…" disabled={blocked} />
        <button type="button" onClick={() => void send(address, () => setAddress(''))} disabled={blocked || address.trim() === ''}>Enviar endereço</button>
      </div>
    </>}
    <details className="ai-login-api-key">
      <summary>Usar chave de API</summary>
      {!running && <div className="form-field">
        <label htmlFor="ai-login-key-provider">Provedor da chave</label>
        <select id="ai-login-key-provider" value={keyProvider} onChange={event => setKeyProvider(event.currentTarget.value as AiLoginProvider)} disabled={blocked}>
          {(Object.keys(names) as AiLoginProvider[]).map(provider => <option key={provider} value={provider}>{names[provider]}</option>)}
        </select>
        <button type="button" onClick={() => void controller.start(keyProvider, { portal: false })} disabled={blocked}>Continuar com chave de API</button>
      </div>}
      {running && <div className="form-field">
        <label htmlFor="ai-login-api-key">Chave de API</label>
        <input id="ai-login-api-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={event => setApiKey(event.currentTarget.value)} disabled={blocked} />
        <button type="button" onClick={() => void send(apiKey, () => setApiKey(''))} disabled={blocked || apiKey.trim() === ''}>Enviar chave</button>
      </div>}
    </details>
    {controller.error && <p className="notice" role="alert">{controller.error}</p>}
  </section>;
}
