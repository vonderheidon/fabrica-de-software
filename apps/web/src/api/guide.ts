import type { GuideSessionOpened } from '#contracts';
import { requestJson } from './http.js';

/** `POST /api/v1/projects/:p/guide`: "Conversar com o Guia" (focuses the open session or opens one); `newSession` is "Nova sessão". */
export async function openGuideSession(projectId: string, newSession: boolean): Promise<GuideSessionOpened> {
  return requestJson<GuideSessionOpened>(`/api/v1/projects/${encodeURIComponent(projectId)}/guide`,
    { method: 'POST', body: JSON.stringify(newSession ? { new_session: true } : {}) });
}
