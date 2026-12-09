export type ToastTone = 'success' | 'attention';
export interface ToastInput { tone: ToastTone; title: string; detail?: string }
/** `renewals` counts how many times the same notice was shown again while it was on screen: each one restarts its timer. */
export interface ToastItem extends ToastInput { id: number; renewals: number }

export const MAX_TOASTS = 3;
export const TOAST_DURATION_MS: Record<ToastTone, number> = { success: 5_000, attention: 9_000 };

/** Adds a toast, keeping at most MAX_TOASTS (oldest leaves first). The same notice (tone, title and detail) already on screen is renewed, never stacked. */
export function pushToast(items: readonly ToastItem[], input: ToastInput, id: number): readonly ToastItem[] {
  const same = items.find((item) => item.tone === input.tone && item.title === input.title && item.detail === input.detail);
  if (same) return items.map((item) => item === same ? { ...item, renewals: item.renewals + 1 } : item);
  return [...items, { ...input, id, renewals: 0 }].slice(-MAX_TOASTS);
}

export function dropToast(items: readonly ToastItem[], id: number): readonly ToastItem[] {
  return items.some((item) => item.id === id) ? items.filter((item) => item.id !== id) : items;
}
