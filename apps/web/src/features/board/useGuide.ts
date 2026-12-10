import { useCallback, useState } from 'react';
import { openGuideSession } from '../../api/guide.js';
import { HttpError } from '../../api/http.js';
import { useToast } from '../../app/Toast.js';

/** "Conversar com o Guia" and "Nova sessão": the toast says what happened; a refusal (no guide profile, a required skill missing) shows its reason and opens nothing. */
export function useGuide(projectId: string | null) {
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const open = useCallback(async (newSession: boolean): Promise<void> => {
    if (!projectId) return;
    setPending(true);
    try {
      const outcome = await openGuideSession(projectId, newSession);
      toast.show(outcome.action === 'opened'
        ? { tone: 'success', title: 'Sessão do Guia aberta', detail: 'O terminal do Guia está no Maestri, na Pasta do projeto.' }
        : outcome.focused === false
          ? { tone: 'success', title: 'Sessão do Guia já aberta', detail: `A Sessão do Guia já está aberta no terminal «${outcome.terminal_name}». Use Nova sessão para abrir outra.` }
          : { tone: 'success', title: 'Sessão do Guia em foco', detail: 'A sessão aberta do projeto foi colocada em foco no Maestri.' });
    } catch (error: unknown) {
      toast.show({ tone: 'attention', title: 'Não foi possível abrir o Guia',
        detail: error instanceof HttpError ? [error.message, error.recovery].filter(Boolean).join(' ') : 'O controlador não confirmou a abertura. Tente de novo.' });
    } finally {
      setPending(false);
    }
  }, [projectId, toast]);
  return { pending, open };
}
