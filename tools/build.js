import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimePath } from './runtime-paths.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const generatedHeader = source => `// Generated from ${source} by tools/build.js.\n`;

async function replaceOutput(root, relative, contents) {
  const filename = path.resolve(root, relative), directory = path.dirname(filename);
  if (await realpath(directory) !== directory) throw new Error('Runtime output directory is redirected: ' + relative);
  const header = generatedHeader(relative.slice(0, -3) + '.ts');
  let existing;
  try {
    if (!(await lstat(filename)).isFile()) throw new Error('Runtime output must be an ordinary file: ' + relative);
    existing = await readFile(filename, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing !== undefined && !existing.startsWith(header)) {
    if (contents === undefined) return;
    throw new Error('Runtime output collides with a source file: ' + relative);
  }
  if (contents === undefined) {
    if (existing !== undefined) await unlink(filename);
    return;
  }
  const updated = header + contents;
  if (existing === updated) return;
  const temporary = filename + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, updated, { flag: 'wx' });
  try { await rename(temporary, filename); }
  catch (error) { await unlink(temporary); throw error; }
}

async function pruneRuntimeOutputs(root, directory, outputs) {
  const fullDirectory = path.join(root, directory);
  let entries;
  try {
    if (await realpath(fullDirectory) !== fullDirectory) return;
    entries = await readdir(fullDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const relative = directory + '/' + entry.name;
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      await pruneRuntimeOutputs(root, relative, outputs);
    } else if (entry.isFile() && entry.name.endsWith('.js') && !outputs.has(relative)
      && runtimePath(relative.slice(0, -3) + '.ts') === relative) {
      try { await replaceOutput(root, relative); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export async function buildRuntime(sourceRoot, { destination = sourceRoot, tracked } = {}) {
  sourceRoot = await realpath(sourceRoot);
  destination = await realpath(destination);
  const { default: ts } = await import('typescript');
  const configPath = path.join(sourceRoot, 'tsconfig.json');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  const diagnosticHost = { getCanonicalFileName: filename => filename, getCurrentDirectory: () => sourceRoot, getNewLine: () => '\n' };
  const requireClean = diagnostics => {
    if (diagnostics.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, diagnosticHost));
  };
  if (error) requireClean([error]);
  // Collect the compiler output separately before replacing runtime modules.
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, sourceRoot, {
    noEmit: false,
    rootDir: sourceRoot,
    outDir: path.join(sourceRoot, 'node_modules/.mediamanager-emit'),
    newLine: ts.NewLineKind.LineFeed
  }, configPath);
  requireClean(parsed.errors);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  requireClean(ts.getPreEmitDiagnostics(program));
  const relative = filename => path.relative(sourceRoot, filename).split(path.sep).join('/');
  const outputs = new Map();
  const files = tracked && new Set(tracked);
  const result = program.emit(undefined, (_output, contents, _bom, _onError, inputs) => {
    if (inputs?.length !== 1) return;
    const source = relative(inputs[0].fileName);
    const target = runtimePath(source);
    if (!target) return;
    if (files && (!files.has(source) || files.has(target))) {
      throw new Error('Runtime output does not have an exclusive tracked TypeScript source: ' + source);
    }
    outputs.set(target, contents);
  });
  requireClean(result.diagnostics);
  for (const [filename, contents] of outputs) await replaceOutput(destination, filename, contents);
  if (sourceRoot === destination) {
    // Find orphaned outputs even after a dependency reinstall removes node_modules.
    for (const directory of ['src', 'packages/plugin-sdk', 'plugins']) {
      await pruneRuntimeOutputs(destination, directory, outputs);
    }
  }
  return [...outputs.keys()].sort();
}

if (import.meta.main) {
  const modules = await buildRuntime(root);
  console.log(`Built ${modules.length} TypeScript modules.`);
}
