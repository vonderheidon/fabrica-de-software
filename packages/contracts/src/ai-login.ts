import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;

/** The subscription the student connects: Claude (OMP provider anthropic) or ChatGPT (OMP provider openai-codex). */
export const AiLoginProvider = Type.Union([Type.Literal('claude'), Type.Literal('chatgpt')]);
export type AiLoginProvider = Static<typeof AiLoginProvider>;

/** `expired`: the 5-minute window ended before `omp login` did. */
export const AiLoginState = Type.Union([Type.Literal('idle'), Type.Literal('running'), Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('expired')]);

export const AiLoginFailure = Type.Union([Type.Literal('AI_LOGIN_FAILED'), Type.Literal('AI_LOGIN_UNAVAILABLE')]);

/** How the AI is connected: `omp login` with a subscription, or an API key stored through `omp auth import`. */
export const AiConnectionMethod = Type.Union([Type.Literal('subscription'), Type.Literal('api_key')]);
export type AiConnectionMethod = Static<typeof AiConnectionMethod>;

/** The AI account kept by the controller. `provider` is `null` for a record from before the provider was stored. */
export const AiConnectionState = Type.Object({ provider: Type.Union([AiLoginProvider, Type.Null()]), method: AiConnectionMethod }, closed);
export type AiConnectionState = Static<typeof AiConnectionState>;

/** Login of the AI provider driven from the panel. `launch_url` is where the portal goes; `relay_active` tells whether the callback relay is listening now. */
export const AiLoginView = Type.Object({
  state: AiLoginState,
  provider: Type.Union([AiLoginProvider, Type.Null()]),
  launch_url: Type.Union([Type.String({ pattern: '^http://localhost:[0-9]{1,5}/launch$' }), Type.Null()]),
  relay_active: Type.Boolean(),
  /** The portal "Fábrica" was taken to the provider and has not been brought back yet. */
  portal_opened: Type.Boolean(),
  /** End of the 5-minute window of the running login. */
  expires_at: Type.Union([Type.String({ minLength: 20, maxLength: 40 }), Type.Null()]),
  error_code: Type.Union([AiLoginFailure, Type.Null()]),
  /** The connected account and how, kept by the controller: `null` while none is. Independent of the state of a login in progress. */
  connection: Type.Union([AiConnectionState, Type.Null()]),
}, closed);
export type AiLoginView = Static<typeof AiLoginView>;

export const AiLoginStart = Type.Object({ provider: AiLoginProvider }, closed);
export type AiLoginStart = Static<typeof AiLoginStart>;

/** One line for the stdin of `omp login`: the address the browser ended on or the authorization code. */
export const AiLoginPaste = Type.Object({ text: Type.String({ minLength: 1, maxLength: 8192, pattern: '^[^\\x00-\\x1f\\x7f]+$' }) }, closed);
export type AiLoginPaste = Static<typeof AiLoginPaste>;

/** An API key typed in the panel: one clean line, saved through OMP's own credential path (`omp auth import`), never through `omp login`. */
export const AiApiKeySave = Type.Object({ provider: AiLoginProvider, key: Type.String({ minLength: 1, maxLength: 4096, pattern: '^[^\\s\\x00-\\x1f\\x7f]+$' }) }, closed);
export type AiApiKeySave = Static<typeof AiApiKeySave>;

/** The key was stored; the key itself is never echoed back. `method` tells the panel the AI is connected by API key. */
export const AiApiKeyView = Type.Object({ provider: AiLoginProvider, method: Type.Literal('api_key') }, closed);
export type AiApiKeyView = Static<typeof AiApiKeyView>;
