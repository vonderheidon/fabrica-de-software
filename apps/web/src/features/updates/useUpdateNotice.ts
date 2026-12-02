import { useEffect, useState } from 'react';
import type { UpdateNoticeView } from '#contracts';
import { requestJson } from '../../api/http.js';

/**
 * Reads the update notice once per page load. The notice is a courtesy: a failed read shows nothing, never an error,
 * and does not touch the rest of the panel. The controller records the cause in its own diagnostic log.
 */
export function useUpdateNotice(): UpdateNoticeView | null {
  const [notice, setNotice] = useState<UpdateNoticeView | null>(null);
  useEffect(() => {
    let active = true;
    requestJson<UpdateNoticeView>('/api/v1/update-notice').then(
      view => { if (active && view.available) setNotice(view); },
      () => undefined);
    return () => { active = false; };
  }, []);
  return notice;
}
