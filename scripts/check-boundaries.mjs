import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const moduleRoot = 'apps/controller/src/modules/';
const controllerRoot = 'apps/controller/src/';
const compositionRoot = `${controllerRoot}composition.ts`;
const nodeModules = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const normalize = (path) => path.replaceAll('\\', '/');
const moduleOf = (path) => normalize(path).startsWith(moduleRoot) ? normalize(path).slice(moduleRoot.length).split('/')[0] : undefined;

/** Static boundaries for production sources. Test fixtures can exercise private seams. */
export function inspectSource(filename, source) {
  const file = normalize(filename);
  const owner = moduleOf(file);
  const contracts = file.startsWith('packages/contracts/src/');
  const web = file.startsWith('apps/web/src/');
  const errors = [];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const launchers = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
  const shellLaunchers = new Set(['exec', 'execSync']);
  const namespaces = new Set();
  const literalCommands = new Map();
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && /^(?:node:)?child_process$/.test(statement.moduleSpecifier.text)) {
      const clause = statement.importClause;
      if (clause?.name) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
        if (launchers.has((element.propertyName ?? element.name).text)) launchers.add(element.name.text);
        if (shellLaunchers.has((element.propertyName ?? element.name).text)) shellLaunchers.add(element.name.text);
      }
    }
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) literalCommands.set(declaration.name.text, declaration.initializer.text);
      }
    }
  }
  // `overrides` swaps internal modules for test doubles; only tests (ignored by inspectTree) and composition.ts itself may name it.
  const overridesForbidden = file.startsWith(controllerRoot) && file !== compositionRoot;
  const callsComposeController = (callee) => (ts.isIdentifier(callee) && callee.text === 'composeController')
    || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'composeController');
  const isOverridesProperty = (property) => (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === 'overrides';
  const report = (message) => { errors.push(`${file}: ${message}`); };
  const inspectImport = (specifier) => {
    if (web && (nodeModules.has(specifier) || /^(?:node:|better-sqlite3(?:\/|$)|@oh-my-pi\/)/.test(specifier))) report('UI cannot import server IO/runtime');
    if (contracts && specifier !== '@sinclair/typebox' && !(specifier.startsWith('.') && normalize(relative(root, resolve(root, dirname(file), specifier))).startsWith('packages/contracts/src/'))) report('contracts must contain schemas/types only; IO/runtime imports are forbidden');
    if ((specifier === 'better-sqlite3' || specifier.startsWith('better-sqlite3/')) && owner !== 'storage') report('SQLite belongs to storage');
    if (specifier.startsWith('@oh-my-pi/') && owner !== 'execution') report('OMP belongs to execution');
    if (specifier.startsWith('#') && specifier !== '#contracts') report('unknown import alias');
    if (!specifier.startsWith('.')) {
      if (specifier.startsWith('@factory/') || specifier.startsWith('apps/') || specifier.startsWith('packages/')) report('use the declared public interface');
      return;
    }
    const target = normalize(relative(root, resolve(root, dirname(file), specifier)));
    const targetOwner = moduleOf(target);
    if (web && target.startsWith('apps/controller/')) report('UI cannot import controller runtime');
    if (targetOwner && targetOwner !== owner && target !== `${moduleRoot}${targetOwner}/index.js`) report('cross-module imports must use index.js');
    if (!contracts && target.startsWith('packages/contracts/') && target !== 'packages/contracts/src/index.js') report('contracts internals are private');
    if (owner && target.startsWith('apps/controller/src/') && !targetOwner) report('modules cannot import HTTP or the composition root');
    if (target.startsWith('../')) report('imports outside the repository are forbidden');
  };
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report('explicit any is forbidden');
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) inspectImport(node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) inspectImport(node.argument.literal.text);
    if (ts.isExternalModuleReference(node) && node.expression && ts.isStringLiteral(node.expression)) inspectImport(node.expression.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteral(argument)) inspectImport(argument.text);
      else report('computed module imports cannot be checked');
    }
    if (overridesForbidden && ts.isCallExpression(node) && callsComposeController(node.expression)) {
      for (const argument of node.arguments) {
        if (ts.isObjectLiteralExpression(argument) && argument.properties.some(isOverridesProperty)) report('internal overrides are test-only');
      }
    }
    const expression = ts.isCallExpression(node) ? node.expression : undefined;
    const member = expression && (ts.isPropertyAccessExpression(expression) ? expression.name.text :
      ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression) ? expression.argumentExpression.text : undefined);
    const namespaceCall = member && launchers.has(member) && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text);
    if (expression && ((ts.isIdentifier(expression) && launchers.has(expression.text)) || namespaceCall)) {
      const command = node.arguments[0];
      const literal = command && (ts.isStringLiteralLike(command) ? command.text : ts.isIdentifier(command) ? literalCommands.get(command.text) : undefined);
      // Recognize a literal leading executable, including exec('gh api ...'). This is
      // a source boundary check, not a shell parser or a subprocess sandbox.
      const shell = ts.isIdentifier(expression) ? shellLaunchers.has(expression.text) : shellLaunchers.has(member);
      const executable = literal && (shell ? /^\s*"([^"]+)"(?:\s|$)|^\s*'([^']+)'(?:\s|$)|^\s*(\S+)/.exec(literal)?.slice(1).find(Boolean) : literal);
      if (executable) {
        if (/(?:^|[\\/])gh$/i.test(executable) && owner !== 'github') report('GH belongs to github');
        if (/(?:^|[\\/])git$/i.test(executable) && owner !== 'workspaces') report('Git belongs to workspaces');
        if (/(?:^|[\\/])(?:maestri|omp)$/i.test(executable) && owner !== 'execution') report('Maestri/OMP belongs to execution');
      }
    }
    if (owner !== 'storage' && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))) {
      if (/\b(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|PRAGMA\s+\w+)/is.test(node.text)) report('SQL belongs to storage');
    }
    if (contracts && (ts.isIdentifier(node) && ['process', 'fetch', 'globalThis', 'require'].includes(node.text))) report('contracts cannot access runtime globals');
    ts.forEachChild(node, visit);
  };
  visit(ast);
  if (/@ts-(?:ignore|nocheck)\b/.test(source)) report('TypeScript suppression is forbidden');
  return [...new Set(errors)];
}

export function inspectTree(directory) {
  const errors = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) errors.push(...inspectTree(path));
    else if (entry.name.endsWith('.sql') && moduleOf(normalize(relative(root, path))) !== 'storage') errors.push(`${path}: SQL belongs to storage`);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) errors.push(...inspectSource(relative(root, path), readFileSync(path, 'utf8')));
  }
  return errors;
}

/** Windows residue the container image no longer supports. Only the Maestri maintenance helpers may keep it. */
const windowsResidue = [
  [/win32/i, 'win32 branch'],
  [/power\s*shell|pwsh/i, 'PowerShell'],
  [/\.exe\b/i, '.exe executable'],
  [/windowsHide|core\.longpaths/i, 'Windows-only option'],
];
const maintenanceScripts = /^scripts\/wire-[a-z-]+\.ps1$/;
// The rule's own definition and its test must spell the forbidden words.
const ruleFiles = new Set(['scripts/check-boundaries.mjs', 'tests/boundaries.test.ts']);
const windowsResidueFile = /\.(?:ps1|psm1|cs|cmd|bat)$/i;

/** Reports Windows-specific code in a repository file; `filename` is relative to the repository root. */
export function inspectWindowsResidue(filename, source) {
  const file = normalize(filename);
  if (maintenanceScripts.test(file) || ruleFiles.has(file)) return [];
  const errors = [];
  if (windowsResidueFile.test(file)) errors.push(`${file}: Windows-only file outside the Maestri maintenance scripts`);
  const lines = source.split('\n');
  for (const [pattern, label] of windowsResidue) {
    const index = lines.findIndex(line => pattern.test(line));
    if (index >= 0) errors.push(`${file}:${index + 1}: ${label} is forbidden outside the Maestri maintenance scripts`);
  }
  return errors;
}

const portabilityRoots = ['apps', 'packages', 'scripts', 'resources', 'tests', 'config', '.github'];
const portabilityFiles = ['Dockerfile', 'package.json', '.env.example', '.dockerignore', '.gitattributes', 'compose.yaml', 'compose.dev.yaml', 'compose.test.yaml'];
const portabilitySkipped = new Set(['node_modules', 'dist', '.cache']);
const textFile = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh|css|html|ps1|cs|cmd|bat)$|(?:^|\/)[^./]+$/i;

export function inspectPortability(directory = root) {
  const errors = [];
  const visit = (path) => {
    const relativePath = normalize(relative(directory, path));
    // Historical schema snapshots and migrations are preserved as published; browser evidence is local, gitignored output.
    if (relativePath === 'resources/storage' || relativePath.startsWith('apps/controller/src/modules/storage/migrations') || relativePath === 'tests/browser/evidence') return;
    const entry = readdirSyncSafe(path);
    if (entry) { for (const child of entry) if (!portabilitySkipped.has(child.name)) visit(resolve(path, child.name)); return; }
    if (textFile.test(relativePath)) errors.push(...inspectWindowsResidue(relativePath, readFileSync(path, 'utf8')));
  };
  for (const name of [...portabilityRoots, ...portabilityFiles]) if (existsSync(resolve(directory, name))) visit(resolve(directory, name));
  return errors;
}
const readdirSyncSafe = (path) => { try { return readdirSync(path, { withFileTypes: true }); } catch { return undefined; } };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = [...['apps/controller/src', 'apps/web/src', 'packages/contracts/src'].flatMap((path) => inspectTree(resolve(root, path))), ...inspectPortability()];
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('Module boundaries, TypeScript conventions and Linux-only portability: OK');
}
