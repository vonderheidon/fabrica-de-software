import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;

/** The login the first-use assistant waits for now. */
export const FirstUseStep = Type.Union([Type.Literal('github'), Type.Literal('ai')]);
export type FirstUseStep = Static<typeof FirstUseStep>;

/**
 * Where the first-use assistant stands, read from what the controller keeps (the linked GitHub account and the AI connection),
 * never from the page. `step` is `null` once both logins are done: the assistant is gone and the rest of the panel is open.
 */
export const FirstUseView = Type.Object({
  step: Type.Union([FirstUseStep, Type.Null()]),
  github_linked: Type.Boolean(),
  ai_connected: Type.Boolean(),
}, closed);
export type FirstUseView = Static<typeof FirstUseView>;
