import { Type, type Static } from '@sinclair/typebox';

/** Result of opening the panel in the portal "Fábrica": the existing portal was re-pointed or a new one was created. */
export const PanelPortalOpened = Type.Object({ state: Type.Union([Type.Literal('reused'), Type.Literal('created')]) }, { additionalProperties: false });
export type PanelPortalOpened = Static<typeof PanelPortalOpened>;
