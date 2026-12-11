// Instruções iniciais de cada papel, copiadas dos recursos do controlador; o Guia ainda não tem texto próprio.
import implementerResource from '../../../../../resources/roles/implementer.v2.json?raw';
import reviewerResource from '../../../../../resources/roles/reviewer.v2.json?raw';
import type { ProfileType } from '#contracts';

export const profilePrompts: Readonly<Record<ProfileType, string>> = {
  implementer: (JSON.parse(implementerResource) as { instructions: string }).instructions,
  reviewer: (JSON.parse(reviewerResource) as { instructions: string }).instructions,
  guide: '',
};
