export type ToastTone = 'success' | 'attention';
export interface ToastInput { tone: ToastTone; title: string; detail?: string }
export interface ToastItem extends ToastInput { id: number }

export const MAX_TOASTS = 3;
export const TOAST_DURATION_MS: Record<ToastTone, number> = { success: 5_000, attention: 9_000 };

/** Adds a toast, keeping at most MAX_TOASTS (oldest leaves first). */
export function pushToast(items: readonly ToastItem[], input: ToastInput, id: number): readonly ToastItem[] {
  return [...items, { ...input, id }].slice(-MAX_TOASTS);
}

export function dropToast(items: readonly ToastItem[], id: number): readonly ToastItem[] {
  return items.some((item) => item.id === id) ? items.filter((item) => item.id !== id) : items;
}
