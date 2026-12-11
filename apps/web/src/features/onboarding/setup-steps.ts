import type { OnboardingStep, ToolOptions } from '#contracts';

export type SetupStep = Exclude<OnboardingStep, 'github'>;

/** GitHub and AI sign-in happen in the first use and live in Configuração; tools only warn when unavailable. */
export const setupSteps: readonly { id: SetupStep; title: string; description: string }[] = [
  { id: 'projects_root', title: 'Pasta dos projetos', description: 'É aqui, no seu computador, que ficam os projetos desta instalação.' },
  { id: 'profiles', title: 'Configurar os perfis', description: 'A fábrica criou os perfis de Implementador, Revisor e Guia: escolha o modelo e o esforço de cada um.' },
];

export const toolLabels = { git: 'Git', gh: 'GitHub CLI (gh)', omp: 'OMP', maestri: 'Maestri' } as const;

/** The wizard opens on the first step not yet confirmed; a missing GitHub link is a warning, not a step. */
export function initialSetupStep(firstIncomplete: OnboardingStep | null, rootConfirmed: boolean): SetupStep {
  if (firstIncomplete === 'projects_root' || firstIncomplete === 'profiles') return firstIncomplete;
  if (firstIncomplete === 'github') return rootConfirmed ? 'profiles' : 'projects_root';
  return 'profiles';
}

export function unavailableTools(observation: ToolOptions | null): string[] {
  if (!observation) return [];
  return (Object.keys(toolLabels) as (keyof typeof toolLabels)[]).filter(tool => observation.tools[tool].state !== 'observed').map(tool => toolLabels[tool]);
}
