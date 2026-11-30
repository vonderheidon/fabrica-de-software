import type { DeliveryMode } from '#contracts';

export const deliveryModeLabel: Record<DeliveryMode, string> = { icr:'ICR (Implementação e Revisão de Código)',commit:'ICR + commit',pr:'ICR + commit + PR (Pull Request no GitHub)' };
export const deliveryModeDescription: Record<DeliveryMode, string> = {
  icr:'Implementar, verificar e revisar; manter a versão aprovada no ambiente da tentativa.',
  commit:'Gravar o commit da versão aprovada na Pasta do projeto, na Branch de entrega escolhida.',
  pr:'Gravar o commit numa branch nova da Pasta do projeto, publicá-la e abrir PR para a branch base.',
};
