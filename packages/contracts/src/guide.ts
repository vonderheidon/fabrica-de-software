import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;

/** `POST /api/v1/projects/:projectId/guide`: "Conversar com o Guia". `new_session` is "Nova sessão". */
export const GuideSessionCommand = Type.Object({ new_session: Type.Optional(Type.Boolean()) }, closed);
export type GuideSessionCommand = Static<typeof GuideSessionCommand>;
/** What the call did: opened a Sessão do Guia, focused the open one or sent it the instruction. */
export const GuideSessionOpened = Type.Object({
  action: Type.Union([Type.Literal('opened'), Type.Literal('focused'), Type.Literal('instructed')]),
  /** Only with `focused`: false when the host cannot bring the terminal to the front. */
  focused: Type.Optional(Type.Boolean()),
  session_id: Type.String({ minLength: 1, maxLength: 128 }),
  terminal_name: Type.String({ minLength: 1, maxLength: 128 }),
}, closed);
export type GuideSessionOpened = Static<typeof GuideSessionOpened>;
