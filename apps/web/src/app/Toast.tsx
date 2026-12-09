import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CloseIcon } from './CloseIcon.js';
import { dropToast, pushToast, TOAST_DURATION_MS, type ToastInput, type ToastItem } from './toast-state.js';
import './styles/toast.css';

export interface ToastApi {
  /** Shows a transient notice at the bottom right of the app. */
  show: (toast: ToastInput) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast requires a ToastProvider.');
  return api;
}

function ToastView({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = setTimeout(() => onDismiss(toast.id), TOAST_DURATION_MS[toast.tone]);
    return () => clearTimeout(timer);
  }, [toast.id, toast.tone, toast.renewals, onDismiss]);
  return <div className={`toast toast-${toast.tone}`} role={toast.tone === 'attention' ? 'alert' : 'status'}>
    <span className="toast-icon" aria-hidden="true">{toast.tone === 'success' ? '✓' : '!'}</span>
    <div className="toast-body"><b className="toast-title">{toast.title}</b>{toast.detail && <p className="toast-detail">{toast.detail}</p>}</div>
    <button type="button" className="toast-dismiss" aria-label="Dispensar aviso" onClick={() => onDismiss(toast.id)}><CloseIcon /></button>
  </div>;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => setItems((current) => dropToast(current, id)), []);
  const show = useCallback((toast: ToastInput) => { const id = nextId.current++; setItems((current) => pushToast(current, toast, id)); }, []);
  const api = useMemo<ToastApi>(() => ({ show }), [show]);
  return <ToastContext.Provider value={api}>
    {children}
    <div className="toast-viewport">{items.map((toast) => <ToastView key={toast.id} toast={toast} onDismiss={dismiss} />)}</div>
  </ToastContext.Provider>;
}
