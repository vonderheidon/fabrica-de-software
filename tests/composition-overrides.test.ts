import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Overrides of internal modules are test-only (SPEC §5.4 item 3). This scan reads the `overrides: { … }` literals of `tests/**` and
 * `apps/**\/*.test.ts` and fails when a file or a key is not listed below. Adding an entry is the review gate: say why the real module cannot be used.
 * Granularity: file + key. Production code is covered by `npm run lint` (`internal overrides are test-only`).
 */
const allowlist: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'tests/fixtures/attempt.ts': {
    workspaces: 'Default of attemptFixture: the real Workspaces with the vi.fn doubles of the fixture on top (withWorkspaces). The doubles control what Git would observe.',
  },
  'tests/fixtures/publication.ts': {
    workspaces: 'Publication needs the delivery, commit and push doubles of publicationFixture over the real Workspaces (withWorkspaces).',
    pipeline: 'Variant composed=false: a module pipeline without `publication`, which the composition does not reproduce (OQ-1 floor a).',
  },
  'tests/fixtures/observation-baseline.ts': {
    workspaces: 'Same workspaces doubles as attemptFixture; stated here because the fixture composes after building its own queue.',
    queue: 'A real Queue over the counted synthetic GitHub, with the host name of the scenario: the read counter must see every queue read.',
  },
  'tests/integration/observation-regressions.test.ts': {
    workspaces: 'The restarted composition keeps the workspaces double of the fixture over the reopened storage, with the same counted GitHub.',
  },
  'tests/integration/remote-scaffold.test.ts': {
    workspaces: 'Scaffold doubles over the real Workspaces (withWorkspaces); the scaffold of the composition uses this single workspaces.',
    projectsFolder: 'The scaffold doubles write under the temporary directory of the fixture, which is the Pasta do projeto of these cases.',
  },
  'tests/integration/scaffold.test.ts': {
    workspaces: 'Scaffold doubles over the real Workspaces (withWorkspaces); the scaffold of the composition uses this single workspaces.',
  },
  'tests/integration/account-binding.test.ts': {
    projectsFolder: 'The Pasta dos projetos of these cases is a temporary directory that counts as mounted (projectsFolderAt); production is always /projetos.',
  },
  'tests/integration/preparations.test.ts': {
    workspaces: 'The origin inspection double over the real Workspaces (withWorkspaces); the preparation routes and the module under test read the same double.',
  },
  'tests/integration/project-deletion-http.test.ts': {
    workspaces: 'The controlled deletion inspector (no real path is ever removed) over the fixture Workspaces; read live, so a spy on it reaches the module.',
    projectsFolder: 'The Pasta dos projetos of the fixture is its temporary directory, which counts as mounted (projectsFolderAt).',
    deletionCoordinator: 'The test schedules by hand: the coordinator keeps acceptance pending (schedule is a spy) and a second coordinator resumes after the reopen.',
  },
  'tests/integration/project-imports.test.ts': {
    workspaces: 'The scripted Git and the origin inspection of the suite over the real Workspaces (withWorkspaces); imports and projects use this single workspaces.',
    projectsFolder: 'The Pasta dos projetos of the suite is its temporary directory, which counts as mounted (projectsFolderAt).',
  },
  'tests/integration/projects-folder.test.ts': {
    workspaces: 'The origin inspection and branch listing doubles over the real Workspaces (withWorkspaces).',
    projectsFolder: 'The listing cases need folders that are or are not mounted, with and without a host path (projectsFolderAt, createProjectsFolder).',
  },
  'tests/integration/projects.test.ts': {
    workspaces: 'The origin inspection and branch listing doubles over the real Workspaces (withWorkspaces); realAdapters cases leave Workspaces real.',
    projectsFolder: 'The Pasta dos projetos of the fixture is its temporary directory, which counts as mounted or not (projectsFolderAt).',
  },
  'tests/integration/storage-transition.test.ts': {
    workspaces: 'The real Workspaces of the install, complete, whose moveProjectStorageTransition a case replaces to simulate a lost response.',
  },
  'tests/native/persistence-controller.mjs': {
    workspaces: 'Script .mjs over dist/ with no access to the helper of tests/fixtures: it hands its own Workspaces double to the compiled composition.',
    preparations: 'Same script: the preparations of the persistence proof, handed by name because withWorkspaces and the fixtures are not reachable from the .mjs.',
    pipeline: 'Same script: the pipeline of the persistence proof, handed by name; the composition then closes Execution directly (I-5).',
  },
  'tests/composition-lifecycle.test.ts': {
    pipeline: 'I-5: Execution is closed directly by the composition when overrides.pipeline replaces the pipeline that would have closed it.',
  },
};

/** The keys of `CompositionOverrides`. A literal that has none of them (preparation overrides, for example) is not a composition override. */
const overrideKeys: ReadonlySet<string> = new Set(['workspaces', 'queue', 'board', 'preparations', 'pipeline', 'projectsFolder', 'deletionCoordinator']);

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function sourceFiles(): string[] {
  const found: string[] = [];
  for (const base of ['tests', 'apps']) {
    for (const entry of readdirSync(join(root, base), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(ts|tsx|mjs)$/u.test(entry.name) || entry.parentPath.includes('node_modules')) continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(root, file).split(sep).join('/');
      if (path.startsWith('tests/') || path.endsWith('.test.ts')) found.push(path);
    }
  }
  return found.sort();
}

function objectLiterals(node: ts.Expression): ts.ObjectLiteralExpression[] {
  if (ts.isObjectLiteralExpression(node)) return [node];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return objectLiterals(node.expression);
  if (ts.isConditionalExpression(node)) return [...objectLiterals(node.whenTrue), ...objectLiterals(node.whenFalse)];
  if (ts.isBinaryExpression(node)) return [...objectLiterals(node.left), ...objectLiterals(node.right)];
  return [];
}

/** Keys used in `overrides: <literal>` (one entry per literal that is a composition override) and the shapes that hide keys. */
export function overrideUses(source: string, fileName = 'file.ts'): { keys: string[]; hidden: string[] } {
  const keys: string[] = []; const hidden: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'overrides') {
      for (const literal of objectLiterals(node.initializer)) {
        const names = literal.properties.map(property => (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) ? property.name.text : null);
        if (!names.some(name => name !== null && overrideKeys.has(name))) continue;
        const collect = (target: ts.ObjectLiteralExpression): void => {
          for (const property of target.properties) {
            if (ts.isSpreadAssignment(property)) {
              // `...(cond ? {} : { workspaces })` is readable; `...other` is not.
              const inner = objectLiterals(ts.isParenthesizedExpression(property.expression) ? property.expression.expression : property.expression);
              if (inner.length === 0) hidden.push(property.getText());
              else inner.forEach(collect);
            } else if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) keys.push(property.name.text);
            else hidden.push(property.getText());
          }
        };
        collect(literal);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true));
  return { keys, hidden };
}

describe('composition overrides are test-only', () => {
  it('reads keys, ignores preparation overrides and flags spreads that hide keys', () => {
    expect(overrideUses("compose({ overrides: { workspaces, queue: q }, other: 1 })").keys).toEqual(['workspaces', 'queue']);
    expect(overrideUses("save({ overrides: { correction_limit: 1 } })")).toEqual({ keys: [], hidden: [] });
    expect(overrideUses("compose({ overrides: ok ? { pipeline } : { workspaces, pipeline: p } })").keys).toEqual(['pipeline', 'workspaces', 'pipeline']);
    expect(overrideUses("compose({ overrides: { workspaces, ...more } })").hidden).toEqual(['...more']);
  });

  it('fails for a file outside the allowlist and for a new key in a listed file', () => {
    const offList = (path: string, source: string): string[] =>
      [...new Set(overrideUses(source, path).keys)].filter(key => !allowlist[path]?.[key]);
    expect(offList('tests/integration/new-file.test.ts', 'compose({ overrides: { workspaces } })')).toEqual(['workspaces']);
    expect(offList('tests/integration/scaffold.test.ts', 'compose({ overrides: { workspaces, queue } })')).toEqual(['queue']);
    expect(offList('tests/integration/scaffold.test.ts', 'compose({ overrides: { workspaces } })')).toEqual([]);
  });

  it('every file and key is on the allowlist, and the allowlist has no stale entry', () => {
    const used = new Map<string, Set<string>>();
    const violations: string[] = [];
    for (const path of sourceFiles()) {
      if (path === 'tests/composition-overrides.test.ts') continue;
      const { keys, hidden } = overrideUses(readFileSync(join(root, path), 'utf8'), path);
      if (keys.length) used.set(path, new Set(keys));
      for (const text of hidden) violations.push(`${path}: "${text}" hides override keys; list each key in the literal`);
      for (const key of new Set(keys)) if (!allowlist[path]?.[key]) violations.push(`${path}: overrides.${key} is not on the allowlist`);
    }
    for (const [path, entries] of Object.entries(allowlist)) {
      for (const key of Object.keys(entries)) if (!used.get(path)?.has(key)) violations.push(`${path}: allowlist entry "${key}" is not used`);
    }
    expect(violations).toEqual([]);
  });
});
