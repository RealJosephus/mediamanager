import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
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
  const origin = existing?.match(/^\/\/ Generated from ([^\r\n]+) by tools\/build\.js\.\r?\n/u)?.[1];
  if (existing !== undefined && !(origin && runtimePath(origin))) {
    if (contents === undefined) return false;
    throw new Error('Runtime output collides with a source file: ' + relative);
  }
  if (contents === undefined) {
    if (existing !== undefined) await rm(filename, { force: true });
    return true;
  }
  const updated = header + contents;
  if (existing === updated) return;
  const temporary = filename + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, updated, { flag: 'wx' });
  try { await rename(temporary, filename); }
  catch (error) { await unlink(temporary); throw error; }
}

async function* runtimeFiles(root, directory) {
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
      yield* runtimeFiles(root, relative);
    } else if (entry.isFile() || entry.isSymbolicLink() && entry.name.endsWith('.ts') &&
      statSync(path.join(root, relative), { throwIfNoEntry: false })?.isFile()) {
      yield relative;
    }
  }
}

export async function cleanStaleOutputs(root, { expected, tracked } = {}) {
  const outputs = expected ?? new Set(), scripts = [];
  for (const directory of ['src', 'packages/plugin-sdk', 'plugins']) {
    for await (const filename of runtimeFiles(root, directory)) {
      if (filename.endsWith('.js')) scripts.push(filename);
      else if (!expected) {
        const target = runtimePath(filename);
        if (target) outputs.add(target);
      }
    }
  }
  for (const filename of scripts) {
    if (outputs.has(filename)) continue;
    if (await replaceOutput(root, filename)) continue;
    if (tracked && !tracked.has(filename)) throw new Error('Untracked JavaScript source in release build: ' + filename);
  }
  return outputs;
}

export async function buildRuntime(sourceRoot, { destination = sourceRoot, tracked } = {}) {
  sourceRoot = await realpath(sourceRoot);
  destination = await realpath(destination);
  const files = tracked && new Set(tracked);
  const expected = await cleanStaleOutputs(sourceRoot, { tracked: files });
  if (destination !== sourceRoot) await cleanStaleOutputs(destination, { expected, tracked: files });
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
  for (const target of expected) {
    if (!outputs.has(target)) throw new Error('Production TypeScript source was not compiled: ' + target.slice(0, -3) + '.ts');
  }
  for (const [filename, contents] of outputs) await replaceOutput(destination, filename, contents);
  return [...outputs.keys()].sort();
}

if (import.meta.main) {
  if (process.argv[2] === '--clean-stale') await cleanStaleOutputs(await realpath(root));
  else {
    const modules = await buildRuntime(root);
    console.log(`Built ${modules.length} TypeScript modules.`);
  }
}
