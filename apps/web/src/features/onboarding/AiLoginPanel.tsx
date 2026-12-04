import { useState } from 'react';
import type { AiConnectionState, AiLoginProvider } from '#contracts';
import { AccountStatusLine } from '../../app/AccountStatusLine.js';
import { useAiLogin, type AiLoginController } from './useAiLogin.js';

const names: Record<AiLoginProvider, string> = { claude: 'Claude', chatgpt: 'ChatGPT' };

/** Conta de IA: assinatura do Claude ou do ChatGPT conectada pelo portal; a chave de API fica como opção secundária, salva direto no OMP (sem login). */
export function AiLoginPanel({ disabled = false, summaryLine = false }: { disabled?: boolean; summaryLine?: boolean }) {
  const login = useAiLogin();
  return summaryLine ? <AiAccountLine controller={login} disabled={disabled} /> : <AiLoginCard controller={login} disabled={disabled} />;
}

const methodLabels: Record<AiConnectionState['method'], string> = { subscription: 'assinatura', api_key: 'chave de API' };

/** Texto da linha de estado: "IA: Claude ✓ (assinatura)". Um registro antigo, sem provedor, aparece só como "conectada". */
export function aiAccountLine(connection: AiConnectionState | null): { value: string; detail: string | null; ok: boolean } {
  if (!connection) return { value: 'não conectada', detail: null, ok: false };
  return { value: connection.provider ? names[connection.provider] : 'conectada', detail: methodLabels[connection.method], ok: true };
}

/** Linha "IA: Claude ✓ (assinatura)" com "Trocar", que abre os controles completos; sem conta conectada eles já ficam abertos. */
function AiAccountLine({ controller, disabled }: { controller: AiLoginController; disabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const view = controller.login;
  if (!view) return null;
  const line = aiAccountLine(view.connection);
  const open = expanded || !line.ok;
  return <section className="card form-section ai-login ai-login-summary" aria-label="Conta de IA">
    <AccountStatusLine label="IA" {...line} switchLabel="Trocar" expanded={open} controlsId="ai-login-controls" disabled={disabled}
      {...(line.ok ? { onToggle: () => setExpanded(value => !value) } : {})} />
    {open && <div id="ai-login-controls" className="account-status-body"><AiLoginCard controller={controller} disabled={disabled} nested /></div>}
  </section>;
}

function AiLoginCard({ controller, disabled, nested = false }: { controller: AiLoginController; disabled: boolean; nested?: boolean }) {
  const [address, setAddress] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyProvider, setKeyProvider] = useState<AiLoginProvider>('claude');
  const view = controller.login;
  if (!view) return null;
  const running = view.state === 'running';
  const retry = view.state === 'failed' || view.state === 'expired';
  const blocked = disabled || controller.busy;
  const send = async (text: string, clear: () => void) => { if (text.trim() !== '' && await controller.paste(text.trim())) clear(); };

  const Wrapper = nested ? 'div' : 'section';
  return <Wrapper className={nested ? 'ai-login-controls' : 'card form-section ai-login'} aria-label="Conta de IA" aria-live="polite">
    {!nested && <div className="settings-section-heading"><div><span className="eyebrow">Conta de IA</span><h3>Claude ou ChatGPT</h3></div></div>}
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
      <form className="form-field" onSubmit={event => { event.preventDefault(); void controller.saveApiKey(keyProvider, apiKey.trim()).then(saved => { if (saved) setApiKey(''); }); }}>
        <fieldset className="ai-login-providers" disabled={blocked}>
          <legend>Provedor da chave</legend>
          {(Object.keys(names) as AiLoginProvider[]).map(provider => <label key={provider}>
            <input type="radio" name="ai-login-key-provider" value={provider} checked={keyProvider === provider} onChange={() => setKeyProvider(provider)} /> {names[provider]}
          </label>)}
        </fieldset>
        <label htmlFor="ai-login-api-key">Chave de API</label>
        <input id="ai-login-api-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={event => setApiKey(event.currentTarget.value)} disabled={blocked} />
        <button type="submit" disabled={blocked || apiKey.trim() === ''}>Salvar chave</button>
      </form>
      {controller.apiKeySaved && <p className="save-success" role="status">IA conectada por chave de API ({names[controller.apiKeySaved.provider]}).</p>}
    </details>
    {controller.error && <p className="notice" role="alert">{controller.error}</p>}
  </Wrapper>;
}
