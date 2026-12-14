type Selection = Map<string, Selection | null>;

/**
 * The fields a query selects, with inline fragments merged into their parent. Enough for the Factory's queries: no named fragments, and an aliased
 * field (`project: node(...)`) keeps the alias as a leaf, so its data passes whole.
 */
function selectionOf(query: string): Selection {
  const tokens = query.replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, ' ').replace(/@include\s*/g, ' ').match(/\.\.\.|[A-Za-z_][A-Za-z0-9_]*|[{}]/g) ?? [];
  const root: Selection = new Map(); const stack: Selection[] = []; let last: string | null = null; let fragment = false;
  for (const token of tokens) {
    if (token === '{') {
      const current = stack.at(-1);
      if (!current) stack.push(root);
      else if (fragment) { stack.push(current); fragment = false; }
      else { const nested: Selection = current.get(last!) ?? new Map(); current.set(last!, nested); stack.push(nested); }
    } else if (token === '}') stack.pop();
    else if (token === '...') fragment = true;
    else if (stack.length && !fragment) { stack.at(-1)!.set(token, stack.at(-1)!.get(token) ?? null); last = token; }
  }
  return root;
}

/** What GitHub returns for `query`: only the fields of `data` that the query selects. Fakes built with it fail when a query forgets a field the code reads. */
export function asGitHubReturns(query: string, data: unknown, selection: Selection = selectionOf(query)): unknown {
  if (Array.isArray(data)) return data.map(entry => asGitHubReturns(query, entry, selection));
  if (data === null || typeof data !== 'object') return data;
  return Object.fromEntries(Object.entries(data).filter(([key]) => selection.has(key))
    .map(([key, value]) => [key, selection.get(key) ? asGitHubReturns(query, value, selection.get(key)!) : value]));
}
