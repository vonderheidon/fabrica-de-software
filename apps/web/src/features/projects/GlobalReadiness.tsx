import type { HttpContextDiagnostic } from '#contracts';
import { useDiagnostics } from '../records/useDiagnostics.js';
import { CurrentDiagnosticNotices } from '../records/DiagnosticNotices.js';

export type GlobalDiagnostics = ReturnType<typeof useDiagnostics>;
export function useGlobalDiagnostics(enabled: boolean): GlobalDiagnostics {
  return useDiagnostics(enabled ? { scope: 'host' } : null);
}

export function globalConditionSection(item: HttpContextDiagnostic): 'github' | 'folder' | 'profiles' | 'integration' | 'configuration' {
  if (item.check === 'github_identity' || item.code.includes('ACCOUNT')) return 'github';
  if (item.check === 'maestri_context') return 'integration';
  if (item.code.includes('PROJECTS_ROOT')) return 'folder';
  if (item.code.includes('PROFILE')) return 'profiles';
  return 'configuration';
}

export function GlobalConditions({ diagnostic, section }: { diagnostic: GlobalDiagnostics; section: ReturnType<typeof globalConditionSection> }) {
  const previousRead = Boolean(diagnostic.error) || diagnostic.stale && !diagnostic.refreshing;
  const select = (items: readonly HttpContextDiagnostic[]) => {
    const relevant = items.filter((item) => globalConditionSection(item) === section);
    return section === 'profiles' && relevant.some((item) => item.code === 'PROFILES_REQUIRED')
      ? relevant.filter((item) => !/^(ONBOARDING_)?(IMPLEMENTER|REVIEWER)_PROFILE_REQUIRED$/.test(item.code)) : relevant;
  };
  return <div className="global-readiness-conditions">
    {select(diagnostic.view?.diagnostics ?? []).some((item) => item.code === 'PROFILES_REQUIRED') && <div className="notice" role="status"><b>Nenhum perfil de execução cadastrado</b><p>{previousRead ? 'A leitura anterior não encontrava perfis.' : 'Cadastre um perfil Implementador e um perfil Revisor em Perfis para preparar novas execuções.'}</p></div>}
    <CurrentDiagnosticNotices items={select(diagnostic.view?.diagnostics ?? []).filter((item) => item.code !== 'PROFILES_REQUIRED')} previous={previousRead} projectId={null} />
  </div>;
}
