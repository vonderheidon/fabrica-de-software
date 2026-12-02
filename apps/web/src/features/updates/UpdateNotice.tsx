import type { UpdateNoticeView } from '#contracts';

/** Tells that a newer release exists and which commands, run on the computer, update the container. */
export function UpdateNotice({ notice }: { notice: UpdateNoticeView }) {
  return <section className="notice update-notice" role="note" aria-labelledby="update-notice-title">
    <b id="update-notice-title">Há uma versão nova da Fábrica: {notice.latest_version}</b>
    <p>Você usa a versão {notice.current_version}. Para atualizar, rode no terminal do computador, na pasta do <code>compose.yaml</code>:</p>
    <pre className="update-notice-commands"><code>{notice.commands.join('\n')}</code></pre>
    <p>Seus projetos, logins e histórico são preservados: ficam na pasta <code>projetos</code> e no volume <code>fabrica-data</code>, fora da imagem.</p>
  </section>;
}
