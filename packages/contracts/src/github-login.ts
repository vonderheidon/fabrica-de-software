import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;

/** Where the login of the GitHub CLI stands. `awaiting_code` lasts only until gh prints the one-time code. */
export const GitHubLoginState = Type.Union([Type.Literal('idle'), Type.Literal('awaiting_code'), Type.Literal('waiting_authorization'),
  Type.Literal('succeeded'), Type.Literal('failed')]);

export const GitHubLoginFailure = Type.Union([Type.Literal('GITHUB_LOGIN_FAILED'), Type.Literal('GITHUB_LOGIN_CODE_TIMEOUT'),
  Type.Literal('GITHUB_LOGIN_TOKEN_ENVIRONMENT'), Type.Literal('GITHUB_LOGIN_UNAVAILABLE')]);

/** Login of the GitHub CLI driven from the panel: the one-time code to copy and the page where it is entered. */
export const GitHubLoginView = Type.Object({
  state: GitHubLoginState,
  code: Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()]),
  verification_uri: Type.Union([Type.Literal('https://github.com/login/device'), Type.Null()]),
  /** The portal "Fábrica" was taken to the device page and has not been brought back yet. */
  portal_opened: Type.Boolean(),
  error_code: Type.Union([GitHubLoginFailure, Type.Null()]),
}, closed);
export type GitHubLoginView = Static<typeof GitHubLoginView>;
