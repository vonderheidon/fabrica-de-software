import type { ReactNode } from 'react';
import { parseInline, parseMarkdown } from './markdown-parse.js';

const inline = (text: string): ReactNode[] => parseInline(text).map((part, index) =>
  part.kind === 'code' ? <code key={index}>{part.text}</code> : part.kind === 'bold' ? <b key={index}>{part.text}</b> : part.text);

export function Markdown({ source }: { source: string }) {
  return <div className="issue-markdown">{parseMarkdown(source).map((block, index) => {
    switch (block.kind) {
      case 'heading': return <h5 key={index}>{inline(block.text)}</h5>;
      case 'paragraph': return <p key={index}>{inline(block.text)}</p>;
      case 'code': return <pre key={index}><code>{block.text}</code></pre>;
      case 'list': { const List = block.ordered ? 'ol' : 'ul'; return <List key={index}>{block.items.map((item, at) => <li key={at}>{inline(item)}</li>)}</List>; }
    }
  })}</div>;
}
