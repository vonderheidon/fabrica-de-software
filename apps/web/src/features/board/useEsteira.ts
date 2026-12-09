import { useCallback, useState } from 'react';
import { HttpError } from '../../api/http.js';
import { saveEsteira } from '../../api/esteira.js';
import { useToast } from '../../app/Toast.js';

/** Turns the esteira on or off with a toast; `onSaved` runs after the controller confirms, so the caller can read the new state. */
export function useEsteira(onSaved: () => void) {
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const set = useCallback(async (ligada: boolean): Promise<void> => {
    setPending(true);
    try {
      await saveEsteira(ligada);
      toast.show(ligada
        ? { tone: 'success', title: 'Esteira ligada', detail: 'Os projetos com automação habilitada voltam a iniciar tentativas pela Fila Ready.' }
        : { tone: 'success', title: 'Novos inícios pausados', detail: 'A tentativa ativa continua sendo acompanhada.' });
      onSaved();
    } catch (error: unknown) {
      toast.show({ tone: 'attention', title: ligada ? 'Não foi possível ligar a esteira' : 'Não foi possível pausar a esteira',
        detail: error instanceof HttpError ? error.message : 'O controlador não confirmou a alteração. Consulte o estado atual antes de tentar de novo.' });
    } finally {
      setPending(false);
    }
  }, [onSaved, toast]);
  return { pending, set };
}
