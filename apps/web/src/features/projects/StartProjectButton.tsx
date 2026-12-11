import { useGuide } from '../board/useGuide.js';

/** "Iniciar projeto": always opens a new Sessão do Guia, which starts with the /grill-with-docs interview. `hasIssues` is the card's: the button shows only while it is `false`; omit it where the project is known to be new. */
export function StartProjectButton({ projectId, hasIssues = false }: { projectId: string; hasIssues?: boolean | null }) {
  const guide = useGuide(projectId);
  if (hasIssues !== false) return null;
  return <button type="button" className="primary" disabled={guide.pending} onClick={() => void guide.open(true, { kind: 'start_project' })}>Iniciar projeto</button>;
}
