import { stat } from 'node:fs/promises';
import type { GitHubExecutableObservation, GitHubSetupDiagnostic } from '#contracts';
import { observeGhVersion, type GitHubContext } from './transport.js';

const diagnostic = (code: string, message: string, recovery: string): GitHubSetupDiagnostic => ({ code, message, recovery });
const unavailable = (state: 'not_found' | 'unavailable', item: GitHubSetupDiagnostic): GitHubExecutableObservation =>
  ({ state, path: null, version: null, diagnostics: [item] });

/**
 * Observes the gh binary at the fixed path of the image. There is no discovery and no saved path: the context comes from the
 * trusted composition (`gh_config`), so a binary on disk never creates GitHub authority.
 */
export async function observeGitHubCli(context: GitHubContext | undefined,
  observeVersion: typeof observeGhVersion = observeGhVersion): Promise<GitHubExecutableObservation> {
  if (!context) return unavailable('unavailable', diagnostic('GITHUB_CONTEXT_UNAVAILABLE',
    'O contexto autorizado do GitHub CLI não está disponível.', 'Inicie a fábrica pelo comando fabrica na imagem e consulte novamente.'));
  try {
    if (!(await stat(context.executable)).isFile()) throw Object.assign(new Error('NOT_FILE'), { code: 'ENOENT' });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? unavailable('not_found', diagnostic('GITHUB_CLI_NOT_FOUND', 'O GitHub CLI não está no caminho fixo da imagem.',
        'Reconstrua a imagem da fábrica; o gh faz parte dela e não pode ser escolhido.'))
      : unavailable('unavailable', diagnostic('GH_CANDIDATE_STAT_FAILED', 'O arquivo do GitHub CLI não pôde ser inspecionado.',
        'Confira as permissões do executável dentro do contêiner e consulte novamente.'));
  }
  const result = await observeVersion(context, 1_500);
  if (result.state !== 'observed' || !result.version) return unavailable('unavailable', diagnostic('GH_VERSION_QUERY_FAILED',
    'O GitHub CLI não respondeu à verificação gh --version.', 'Confira a imagem da fábrica e consulte novamente.'));
  return { state: 'observed', path: context.executable, version: result.version, diagnostics: [] };
}
