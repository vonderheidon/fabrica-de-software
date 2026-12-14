import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;

/** Target of a card action on the Quadro ("Triar com o Guia", "Retomar triagem", "Próximo ticket", "Gerar tickets" or "Iniciar projeto"). */
export const GuideSessionTarget = Type.Union([
  Type.Object({ kind: Type.Literal('triage'), issue_number: Type.Integer({ minimum: 1 }), resume: Type.Optional(Type.Boolean()) }, closed),
  Type.Object({ kind: Type.Literal('next_ticket'), map_number: Type.Integer({ minimum: 1 }), ticket_number: Type.Integer({ minimum: 1 }) }, closed),
  Type.Object({ kind: Type.Literal('generate_tickets'), issue_number: Type.Integer({ minimum: 1 }) }, closed),
  Type.Object({ kind: Type.Literal('start_project') }, closed),
]);
export type GuideSessionTarget = Static<typeof GuideSessionTarget>;

/** `POST /api/v1/projects/:projectId/guide`: "Conversar com o Guia", or a card action (`target`). `new_session` is "Nova sessão". */
export const GuideSessionCommand = Type.Object({ new_session: Type.Optional(Type.Boolean()), target: Type.Optional(GuideSessionTarget) }, closed);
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
