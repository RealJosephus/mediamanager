import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { withRuntimePaths } from '../runtime-paths.ts';
import { isTestFile } from '../validation/test-selection.ts';
import { dependencyClosure, type SourceDependencies } from '../validation/dependency-closure.ts';
import { isJsonObject } from '../validation/json-object.ts';
import { repositoryRoot, validationPath } from '../validation/paths.ts';

interface Change { status: string; path: string; previousPath?: string }
interface Reason { code: string; path?: string; consumer?: string; detail?: string }
interface Comparison {
  event: string | null;
  baseSha: string | null;
  headSha: string | null;
  changes: Change[];
  fallbackReasons: Reason[];
}
interface Owner { test: string; consumer: string; kind: string }
interface Match extends Owner { changedPath: string }
interface Impact extends Comparison {
  schemaVersion: 1;
  mode: 'allavailable' | 'affected' | 'not-applicable';
  affected: string[];
  matches: Match[];
  documentationOnly: string[];
}
export interface ClassifiedTests {
  records: { path: string; selected: boolean; reasons: Reason[]; impact?: Match[] }[];
}
type Reference = { required: boolean; logicalPath: string } & (
  { dynamic: true } | { dynamic?: false; filename: string; kind?: string }
);
interface InventoryEntry extends SourceDependencies {
  test: boolean;
  imports: string[];
  importedFiles: string[];
  fixtureReferences: { filename: string }[];
  declaredReferences: Reference[];
  unresolvedExecutables?: readonly unknown[];
  repositoryInspections?: readonly unknown[];
}
type Inventory = { entries: InventoryEntry[] };

// Policy names are not readFile inputs; keep them separate from input-path declarations.
const documentation = new Set(['README.md']);
const inventoryPath = (filename: string) => /^(?:src|tests|tools|plugins|packages)\//u.test(filename);
const commitId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value) && !/^0+$/u.test(value);
const gitPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\\\0\uFFFD]/u.test(value)
  && !value.startsWith('/') && !value.split('/').some(part => !part || part === '.' || part === '..');
const globalInput = (filename: string) => filename.startsWith('.github/') || filename.startsWith('tools/ci/')
  || filename.startsWith('tools/validation/') || filename.startsWith('scripts/') || filename === 'tools/check.ts'
  || /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|Directory\.Build\.(?:props|targets)|global\.json|\.npmrc)$/u.test(filename)
  || ['.gitattributes', '.gitignore', '.gitmodules', 'tsconfig.json', 'tsconfig.tests.json', 'tsconfig.tools.json', 'tools/build.ts', 'tools/cli-entry.ts', 'tools/runtime-paths.ts'].includes(filename);

function git(args: string[]) {
  return spawnSync('git', args, { cwd: repositoryRoot, windowsHide: true, encoding: 'utf8',
    timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
}

export function parseGitChanges(output: string): Change[] {
  if (typeof output !== 'string' || output && !output.endsWith('\0')) throw new Error('Git diff must be NUL terminated.');
  const parts = output.split('\0'); parts.pop();
  const changes: Change[] = [], seen = new Set<string>();
  for (let index = 0; index < parts.length;) {
    const status = parts[index++];
    if (!/^(?:[AMDT]|[RC][0-9]+)$/u.test(status)) throw new Error('Unsupported Git change status.');
    const previousPath = /^[RC]/u.test(status) ? parts[index++] : undefined;
    const filename = parts[index++];
    if (!gitPath(filename) || previousPath !== undefined && !gitPath(previousPath) || seen.has(filename)) {
      throw new Error('Invalid or duplicate Git change path.');
    }
    seen.add(filename);
    changes.push({ status, path: filename, ...(previousPath !== undefined && { previousPath }) });
  }
  return changes;
}

/** Compare the candidate actually checked out by Actions; never guess a base. */
export async function changedFilesForEvent(environment: NodeJS.ProcessEnv, { runGit = git, readEvent = readFile }: {
  runGit?: (args: string[]) => { status: number | null; stdout: string };
  readEvent?: (filename: string, encoding: 'utf8') => Promise<string>;
} = {}): Promise<Comparison> {
  const result: Comparison = { event: environment.GITHUB_EVENT_NAME ?? null, baseSha: null, headSha: null,
    changes: [], fallbackReasons: [] };
  const fallback = (code: string, detail?: string) => { result.fallbackReasons.push({ code, ...(detail && { detail }) }); return result; };
  if (result.event !== 'push' && result.event !== 'pull_request') return fallback('unsupported-automatic-event');
  if (!environment.GITHUB_EVENT_PATH) return fallback('event-unavailable');
  let event: unknown;
  try { event = JSON.parse(await readEvent(environment.GITHUB_EVENT_PATH, 'utf8')); }
  catch (error) { return fallback('event-unavailable', error instanceof Error ? error.message : String(error)); }
  if (!isJsonObject(event)) return fallback('invalid-event-payload');
  const head = runGit(['rev-parse', '--verify', 'HEAD']);
  result.headSha = head.status === 0 ? head.stdout.trim() : null;
  if (!commitId(result.headSha) || result.headSha !== environment.GITHUB_SHA) return fallback('candidate-sha-mismatch');
  if (result.event === 'push') {
    result.baseSha = typeof event.before === 'string' ? event.before : null;
    if (event.forced) return fallback('force-push');
    if (event.after !== result.headSha) return fallback('push-head-mismatch');
  } else {
    const pull = event.pull_request;
    const base = isJsonObject(pull) && isJsonObject(pull.base) ? pull.base.sha : null;
    const candidate = isJsonObject(pull) && isJsonObject(pull.head) ? pull.head.sha : null;
    result.baseSha = typeof base === 'string' ? base : null;
    const first = runGit(['rev-parse', '--verify', 'HEAD^1']), second = runGit(['rev-parse', '--verify', 'HEAD^2']);
    if (first.status !== 0 || second.status !== 0 || first.stdout.trim() !== result.baseSha
      || second.stdout.trim() !== candidate) return fallback('pull-request-merge-parents-mismatch');
  }
  if (!commitId(result.baseSha)) return fallback('missing-base-sha');
  if (runGit(['cat-file', '-e', result.baseSha + '^{commit}']).status !== 0) return fallback('base-commit-unavailable');
  if (runGit(['merge-base', '--is-ancestor', result.baseSha, result.headSha]).status !== 0) return fallback('base-not-ancestor');
  if (runGit(['diff', '--quiet', 'HEAD', '--']).status !== 0) return fallback('dirty-candidate');
  const diff = runGit(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z',
    result.baseSha, result.headSha, '--']);
  if (diff.status !== 0) return fallback('git-diff-unavailable');
  try { result.changes = parseGitChanges(diff.stdout); }
  catch (error) { return fallback('invalid-git-diff', error instanceof Error ? error.message : String(error)); }
  if (!result.changes.length) return fallback('empty-comparison');
  return result;
}

function relativeInput(filename: string) {
  if (typeof filename !== 'string') return null;
  const absolute = path.resolve(repositoryRoot, filename);
  const relative = path.relative(repositoryRoot, absolute).replaceAll('\\', '/');
  return gitPath(relative) ? relative : null;
}

/** Version one narrows only test-source edits and reviewed documentation.
 * Resource edits need the complete recursive manifest ownership graph first.
 * Production source, oracle projects and unbound data require all available tests.
 * Runtime media/temp-file I/O is not treated as a repository dependency. */
export function selectAffected({ dependencies, tracked, comparison, environment = {} }: {
  dependencies: Inventory; tracked: ReadonlySet<string>; comparison: Comparison; environment?: NodeJS.ProcessEnv;
}): Impact {
  const plan: Impact = { schemaVersion: 1, mode: 'allavailable', ...comparison,
    fallbackReasons: [...(comparison.fallbackReasons ?? [])], affected: [], matches: [], documentationOnly: [] };
  const fallback = (reason: Reason) => plan.fallbackReasons.push(reason);
  if (plan.fallbackReasons.length) return plan;
  if (!comparison.changes.length) { fallback({ code: 'empty-comparison' }); return plan; }
  for (const change of comparison.changes) {
    if (!['A', 'M'].includes(change.status)) fallback({ code: 'change-needs-base-graph', ...change });
    else if (!tracked.has(change.path)) fallback({ code: 'changed-input-not-tracked', path: change.path });
    else if (globalInput(change.path)) fallback({ code: 'global-validation-input', path: change.path });
    else if (/\.(?:json|wasm)$/u.test(change.path)) fallback({ code: 'recursive-input-ownership-not-proven', path: change.path });
    else if (!isTestFile(change.path) && !documentation.has(change.path)) {
      fallback({ code: 'unsupported-impact-category', path: change.path });
    }
  }
  if (plan.fallbackReasons.length) return plan;
  const owners = new Map<string, Owner[]>(), directories: (Owner & { path: string })[] = [], inspectors = new Set<string>();
  const own = (filename: string | null, test: string, consumer: string, kind: string) => {
    if (!filename) return;
    const owner = { test, consumer, kind };
    const existing = owners.get(filename);
    if (existing) existing.push(owner);
    else owners.set(filename, [owner]);
  };
  const ownDirectory = (filename: string, test: string, consumer: string, kind: string) => {
    const relative = relativeInput(filename);
    if (relative) directories.push({ path: relative, test, consumer, kind });
  };
  for (const test of dependencies.entries.filter(entry => entry.test)) {
    let closure;
    try { closure = dependencyClosure(dependencies, [test.path]); }
    catch (error) { fallback({ code: 'unresolved-dependency-graph', consumer: test.path, detail: error instanceof Error ? error.message : String(error) }); continue; }
    for (const entry of closure) {
      if (entry.unresolvedExecutables?.length) fallback({ code: 'unresolved-execution-inputs', consumer: entry.path });
      own(entry.path, test.path, entry.path, 'source-closure');
      if (entry.repositoryInspections?.length) inspectors.add(test.path);
      for (const filename of entry.importedFiles ?? []) own(relativeInput(filename), test.path, entry.path, 'imported-file');
      for (const fixture of entry.fixtureReferences ?? []) {
        own(relativeInput(fixture.filename), test.path, entry.path, 'fixture-file');
        ownDirectory(path.dirname(fixture.filename), test.path, entry.path, 'fixture-directory');
      }
      for (const reference of (entry.declaredReferences ?? []).filter(value => value.required)) {
        if (reference.dynamic) {
          const prefix = reference.logicalPath.split(/\$\{|[?*]/u)[0];
          if (!prefix || prefix === '.') { fallback({ code: 'unbounded-declared-input', consumer: entry.path }); continue; }
          ownDirectory(validationPath(prefix.endsWith('/') ? prefix : path.dirname(prefix), repositoryRoot, environment),
            test.path, entry.path, 'declared-input-directory');
        } else {
          own(relativeInput(reference.filename), test.path, entry.path, 'declared-input');
          if (reference.kind === 'directory') ownDirectory(reference.filename, test.path, entry.path, 'declared-input-directory');
          else if (reference.kind === 'file') ownDirectory(path.dirname(reference.filename), test.path, entry.path, 'declared-input-directory');
        }
      }
    }
  }
  if (plan.fallbackReasons.length) return plan;
  const affected = new Set<string>();
  for (const change of comparison.changes) {
    const matches = [...(owners.get(change.path) ?? []), ...directories.filter(directory => change.path.startsWith(directory.path + '/'))];
    // The inventory and input-capture modules inspect tracked repository inputs,
    // including test sources read as data by validation regression tests.
    if (inventoryPath(change.path)) for (const test of inspectors) matches.push({ test, consumer: 'repository-inventory', kind: 'repository-inspection' });
    const specific = matches.filter(match => match.kind !== 'repository-inspection');
    if (!specific.length) {
      if (documentation.has(change.path)) { plan.documentationOnly.push(change.path); continue; }
      fallback({ code: 'changed-input-without-owner', path: change.path }); continue;
    }
    for (const match of matches) {
      affected.add(match.test);
      plan.matches.push({ test: match.test, changedPath: change.path, consumer: match.consumer, kind: match.kind });
    }
  }
  if (plan.fallbackReasons.length) return plan;
  plan.affected = [...affected].sort();
  plan.matches = [...new Map(plan.matches.map(match => [JSON.stringify(match), match])).values()];
  plan.mode = plan.affected.length ? 'affected' : plan.documentationOnly.length === comparison.changes.length ? 'not-applicable' : 'allavailable';
  if (plan.mode === 'allavailable') fallback({ code: 'unproven-empty-selection' });
  return plan;
}

export function applyAffectedSelection(classification: ClassifiedTests, plan: Pick<Impact, 'affected' | 'matches'> & { mode: string }) {
  if (!['affected', 'not-applicable'].includes(plan.mode)) return;
  const affected = new Set(plan.affected);
  for (const record of classification.records) {
    record.impact = plan.matches.filter(match => match.test === record.path);
    if (!affected.has(record.path)) { record.selected = false; record.reasons.push({ code: 'not-affected' }); }
  }
}

export function affectedUnavailable(classification: ClassifiedTests, plan: { mode: string; affected: readonly string[] }) {
  if (plan.mode !== 'affected') return [];
  return plan.affected.flatMap(filename => {
    const record = classification.records.find(record => record.path === filename);
    return record?.selected ? [] : [{ code: 'affected-test-unavailable', filename, reasons: record?.reasons ?? [{ code: 'test-not-discovered' }] }];
  });
}

export function unavailableChangedTests(classification: ClassifiedTests, plan: { mode: string; changes: readonly Change[] }, dependencies: Inventory) {
  if (plan.mode !== 'allavailable' || !plan.changes.length) return [];
  const dependents = new Map<string, string[]>();
  for (const entry of dependencies.entries) {
    const inputs = [...entry.imports, ...entry.importedFiles.map(relativeInput),
      ...entry.fixtureReferences.map(reference => relativeInput(reference.filename)),
      ...entry.declaredReferences.filter(reference => !reference.dynamic).map(reference => relativeInput(reference.filename))];
    for (const input of new Set(inputs.filter(input => input !== null))) {
      const existing = dependents.get(input);
      if (existing) existing.push(entry.path);
      else dependents.set(input, [entry.path]);
    }
  }
  const changedPaths = plan.changes.flatMap(change => change.previousPath ? [change.path, change.previousPath] : [change.path]);
  const consumers = new Set(withRuntimePaths(changedPaths));
  // Adding to the Set walks the reverse dependency graph without revisiting cycles.
  for (const input of consumers) for (const consumer of dependents.get(input) ?? []) consumers.add(consumer);
  return classification.records.filter(record => !record.selected && consumers.has(record.path))
    .map(record => ({ path: record.path, reasons: record.reasons }));
}
