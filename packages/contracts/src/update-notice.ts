import { Type, type Static } from '@sinclair/typebox';

/**
 * Whether a release newer than the running controller exists. A failed lookup is never an error here: it reads as "no update"
 * (`available: false`, `latest_version: null`) and only the controller's diagnostic log records it.
 */
export const UpdateNoticeView = Type.Object({
  available: Type.Boolean(),
  current_version: Type.String(),
  latest_version: Type.Union([Type.String(), Type.Null()]),
  /** Host commands that update the container; empty unless `available`. */
  commands: Type.Array(Type.String()),
}, { additionalProperties: false });
export type UpdateNoticeView = Static<typeof UpdateNoticeView>;
