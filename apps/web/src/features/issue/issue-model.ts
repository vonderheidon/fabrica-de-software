import type { BoardColumnKey, DeliveryMode, IssueSettingsInput, IssueSettingsSection, IssueView } from '#contracts';

/** The form of Como executar. `project` is "Padrão do projeto"; `custom` is "Ajustes só para esta issue". Empty strings leave a choice to the project default. */
export interface SettingsDraft {
  mode: 'project' | 'custom';
  deliveryMode: DeliveryMode | '';
  implementer: string;
  reviewer: string;
  branch: '' | 'existing' | 'new';
  branchName: string;
  guidance: string;
}

export const EMPTY_INPUT: IssueSettingsInput = { delivery_mode: null, implementer_profile_id: null, reviewer_profile_id: null, delivery_branch: null, guidance: '' };

const columnLabels: Record<BoardColumnKey, string> = { backlog: 'Backlog', ready: 'Ready', in_progress: 'In Progress', in_review: 'In Review', done: 'Done' };
export const statusLabel = (column: IssueView['column']): string => column ? columnLabels[column] : 'Fora do Quadro';

/** A profile that was deleted is not offered again: the draft leaves it unselected and the warning says why. */
export function draftOf(section: IssueSettingsSection): SettingsDraft {
  const saved = section.saved;
  if (!saved) return { mode: 'project', deliveryMode: '', implementer: '', reviewer: '', branch: '', branchName: '', guidance: '' };
  const live = (role: 'implementer' | 'reviewer', id: string | null): string => id !== null && section.profiles[role].some(profile => profile.id === id) ? id : '';
  return { mode: 'custom', deliveryMode: saved.delivery_mode ?? '', implementer: live('implementer', saved.implementer_profile_id), reviewer: live('reviewer', saved.reviewer_profile_id),
    branch: saved.delivery_branch?.kind ?? '', branchName: saved.delivery_branch?.kind === 'new' ? saved.delivery_branch.name ?? '' : '', guidance: saved.guidance };
}

export function inputOf(draft: SettingsDraft): IssueSettingsInput {
  const name = draft.branchName.trim();
  return {
    delivery_mode: draft.deliveryMode || null,
    implementer_profile_id: draft.implementer || null,
    reviewer_profile_id: draft.reviewer || null,
    delivery_branch: draft.branch === '' ? null : draft.branch === 'existing' ? { kind: 'existing' } : name ? { kind: 'new', name } : { kind: 'new' },
    guidance: draft.guidance.trim(),
  };
}

const savedInput = (section: IssueSettingsSection): IssueSettingsInput => section.saved
  ? { delivery_mode: section.saved.delivery_mode, implementer_profile_id: section.saved.implementer_profile_id, reviewer_profile_id: section.saved.reviewer_profile_id,
    delivery_branch: section.saved.delivery_branch, guidance: section.saved.guidance }
  : EMPTY_INPUT;

/** Whether Salvar ajustes has anything to do: going back to the default needs saved settings; custom needs a change from what is saved. */
export function isDirty(section: IssueSettingsSection, draft: SettingsDraft): boolean {
  if (draft.mode === 'project') return section.saved !== null;
  return JSON.stringify(inputOf(draft)) !== JSON.stringify(savedInput(section));
}

export function lockedMessage(reason: NonNullable<IssueSettingsSection['locked_reason']>): string {
  switch (reason) {
    case 'attempt_active': return 'Esta issue tem uma tentativa em andamento: os ajustes ficam somente leitura até ela terminar.';
    case 'not_in_board': return 'Esta issue não está no Quadro lido. Sincronize o Quadro para editar os ajustes.';
    case 'not_executable': return 'Os ajustes só podem ser editados em cards que podem ser executados (disponíveis, na Fila Ready ou para reexecutar).';
  }
}

const outcomeLabels = { delivered: 'Entregue', rejected: 'Rejeitada', failed: 'Falhou', cancelled: 'Cancelada', interrupted: 'Interrompida' } as const;
export function lastAttemptLabel(attempt: IssueView['last_attempt']): string {
  if (!attempt) return 'Nenhuma';
  return attempt.active ? 'Em andamento' : outcomeLabels[attempt.outcome ?? 'failed'];
}
