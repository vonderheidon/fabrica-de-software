import type { GuideSessionOpened, GuideSessionTarget } from '#contracts';
import { requestJson } from './http.js';

/** `POST /api/v1/projects/:p/guide`: "Conversar com o Guia" or a card action (`target`); `newSession` is "Nova sessão". */
export async function openGuideSession(projectId: string, newSession: boolean, target?: GuideSessionTarget): Promise<GuideSessionOpened> {
  return requestJson<GuideSessionOpened>(`/api/v1/projects/${encodeURIComponent(projectId)}/guide`,
    { method: 'POST', body: JSON.stringify({ ...(newSession ? { new_session: true } : {}), ...(target ? { target } : {}) }) });
}
