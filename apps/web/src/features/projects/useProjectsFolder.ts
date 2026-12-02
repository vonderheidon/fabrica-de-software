import { useCallback, useEffect, useState } from 'react';
import { ProjectsFolderView } from '#contracts';
import { Value } from '@sinclair/typebox/value';
import { requestJson } from '../../api/http.js';

export type ProjectsFolderLoad =
  | { status: 'loading' }
  | { status: 'ready'; view: ProjectsFolderView }
  | { status: 'error'; message: string };

export function useProjectsFolder(): { load: ProjectsFolderLoad; reload: () => void } {
  const [load, setLoad] = useState<ProjectsFolderLoad>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setLoad({ status: 'loading' });
    requestJson<unknown>('/api/v1/projects-folder').then((data) => {
      if (!current) return;
      if (!Value.Check(ProjectsFolderView, data)) throw new Error('Resposta inválida da Pasta dos projetos.');
      setLoad({ status: 'ready', view: data });
    }).catch((error: unknown) => {
      if (current) setLoad({ status: 'error', message: error instanceof Error ? error.message : 'Não foi possível consultar a Pasta dos projetos.' });
    });
    return () => { current = false; };
  }, [attempt]);
  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  return { load, reload };
}
