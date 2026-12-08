import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runtimePath } from './runtime-paths.ts';
import { isCliEntry } from './cli-entry.ts';

import type ts from 'typescript';

interface BuildOutput { source: string; contents: string }

function errorCode(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

const generatedHeader = (source: string) => `// Generated from ${source} by tools/build.ts.\n`;
const javascript = /\.[cm]?js$/u;
const generatedSource = (contents: string | undefined) => contents?.match(/^(?:#![^\r\n]*\r?\n)?\/\/ Generated from ([^\r\n]+) by tools\/build\.[tj]s\.\r?\n/u)?.[1];

async function readRuntimeFile(root: string, relative: string) {
  const filename = path.resolve(root, relative), directory = path.dirname(filename);
  if (await realpath(directory) !== directory) throw new Error('Runtime output directory is redirected: ' + relative);
  try {
    if (!(await lstat(filename)).isFile()) throw new Error('Runtime output must be an ordinary file: ' + relative);
    return await readFile(filename, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export async function writeBuildOutput(filename: string, contents: string | Uint8Array, temporaryDirectory = path.dirname(filename)): Promise<void> {
  const temporary = path.join(temporaryDirectory, randomUUID() + '.tmp');
  const handle = await open(temporary, 'wx');
  try {
    try { await handle.writeFile(contents); }
    finally { await handle.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, filename); return; }
      catch (error) {
        const code = errorCode(error);
        if (code === 'EXDEV' && temporaryDirectory !== path.dirname(filename)) break;
        if (process.platform !== 'win32' || attempt >= 3 || !['EBUSY', 'EACCES', 'EPERM'].includes(code ?? '')) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } catch (error) {
    try { await unlink(temporary); }
    catch (cleanup) { throw new AggregateError([error, cleanup], error instanceof Error ? error.message : String(error), { cause: error }); }
    throw error;
  }
  // A checkout may mount a package on its own volume. Keep the final replacement atomic there too.
  await unlink(temporary);
  await writeBuildOutput(filename, contents);
}

async function replaceOutput(root: string, relative: string, output: BuildOutput, temporaryDirectory?: string) {
  const existing = await readRuntimeFile(root, relative);
  const origin = generatedSource(existing);
  if (existing !== undefined && !(origin && runtimePath(origin))) {
    throw new Error('Runtime output collides with a source file: ' + relative);
  }
  const updated = output.contents.replace(/^(#![^\r\n]*\r?\n)?/u, prefix => prefix + generatedHeader(output.source));
  if (existing === updated) return;
  await writeBuildOutput(path.join(root, relative), updated, temporaryDirectory);
}

async function* runtimeFiles(canonicalRoot: string, directory: string): AsyncGenerator<string> {
  const fullDirectory = path.join(canonicalRoot, directory);
  let entries;
  try {
    if (await realpath(fullDirectory) !== fullDirectory) return;
    entries = await readdir(fullDirectory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const relative = directory + '/' + entry.name;
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      yield* runtimeFiles(canonicalRoot, relative);
    } else if (entry.isFile() || entry.isSymbolicLink() && (javascript.test(entry.name) ||
      runtimePath(relative) && statSync(path.join(canonicalRoot, relative), { throwIfNoEntry: false })?.isFile())) {
      yield relative;
    }
  }
}

export async function cleanStaleOutputs(root: string, { expected, tracked }: { expected?: Set<string>, tracked?: ReadonlySet<string> } = {}) {
  const canonicalRoot = await realpath(root);
  const outputs = expected ?? new Set<string>(), scripts = [];
  for (const directory of ['src', 'packages/plugin-sdk', 'plugins']) {
    for await (const filename of runtimeFiles(canonicalRoot, directory)) {
      if (javascript.test(filename)) scripts.push(filename);
      else if (!expected) {
        const target = runtimePath(filename);
        if (target) {
          if (outputs.has(target)) throw new Error('Production TypeScript sources share a runtime output: ' + target);
          outputs.add(target);
        }
      }
    }
  }
  for (const filename of scripts) {
    if (outputs.has(filename) && !tracked) continue;
    const contents = await readRuntimeFile(canonicalRoot, filename);
    if (contents === undefined) continue;
    const origin = generatedSource(contents);
    if (origin && runtimePath(origin)) {
      if (!outputs.has(filename)) {
        const targetPath = path.resolve(canonicalRoot, filename);
        const rel = path.relative(canonicalRoot, targetPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('Refusing to remove stale output outside build root: ' + filename);
        }
        await unlink(targetPath);
      }
    } else if (outputs.has(filename)) {
      throw new Error('Runtime output collides with a source file: ' + filename);
    } else if (tracked && !tracked.has(filename)) {
      throw new Error('Untracked JavaScript source in release build: ' + filename);
    }
  }
  return outputs;
}

function verifyRelativeImports(ts: typeof import('typescript'), sourceRoot: string, outputs: ReadonlyMap<string, BuildOutput>, tracked?: ReadonlySet<string>) {
  const checked = new Set();
  for (const [filename, { contents }] of outputs) {
    const parent = pathToFileURL(path.join(sourceRoot, filename));
    for (const { fileName: specifier } of ts.preProcessFile(contents, true, true).importedFiles) {
      const runtimePrefix = '@mediamanager/server-runtime/';
      if (!specifier.startsWith(runtimePrefix) && !/^\.{1,2}\//u.test(specifier)) continue;
      const implementation = specifier.startsWith(runtimePrefix) ? path.join(sourceRoot, 'src', specifier.slice(runtimePrefix.length))
        : fileURLToPath(new URL(specifier, parent));
      if (!javascript.test(implementation)) continue;
      const relative = path.relative(sourceRoot, implementation).split(path.sep).join('/');
      if (outputs.has(relative) || checked.has(relative)) continue;
      if (!ts.sys.fileExists(implementation) || tracked && !tracked.has(relative)) {
        throw new Error(`Missing runtime module ${specifier} imported by ${filename}`);
      }
      checked.add(relative);
    }
  }
}

function inlineRuntimeMap({ source, contents }: BuildOutput, externalMap?: string) {
  const directive = '//# sourceMappingURL=', data = 'data:application/json;base64,';
  const start = contents.lastIndexOf(directive);
  if (start < 0) return contents;
  const url = contents.slice(start + directive.length).trimEnd();
  if (!externalMap && !url.startsWith(data)) return contents;
  const map = JSON.parse(externalMap ?? Buffer.from(url.slice(data.length), 'base64').toString('utf8'));
  // The executable sits beside its source and has one extra ownership comment after any hashbang.
  if (!map.sourceRoot) map.sources = [path.posix.basename(source)];
  map.mappings = contents.startsWith('#!') ? map.mappings.replace(/^[^;]*/u, '$&;') : ';' + map.mappings;
  return contents.slice(0, start) + directive + data + Buffer.from(JSON.stringify(map)).toString('base64') + '\n';
}

export async function buildRuntime(sourceRoot: string, { destination = sourceRoot, tracked, temporaryDirectory }: {
  destination?: string; tracked?: Iterable<string>; temporaryDirectory?: string;
} = {}) {
  sourceRoot = await realpath(sourceRoot);
  destination = await realpath(destination);
  const files = tracked && new Set(tracked);
  const expected = await cleanStaleOutputs(sourceRoot, { tracked: files });
  if (destination !== sourceRoot) await cleanStaleOutputs(destination, { expected, tracked: files });
  const { default: ts } = await import('typescript');
  const configPath = path.join(sourceRoot, 'tsconfig.json');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  const diagnosticHost: ts.FormatDiagnosticsHost = { getCanonicalFileName: filename => filename, getCurrentDirectory: () => sourceRoot, getNewLine: () => '\n' };
  const requireClean = (diagnostics: readonly ts.Diagnostic[]) => {
    if (diagnostics.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, diagnosticHost));
  };
  if (error) requireClean([error]);
  // Collect the compiler output separately before replacing runtime modules.
  const outDir = path.join(sourceRoot, 'node_modules/.mediamanager-emit');
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, sourceRoot, {
    noEmit: false,
    rootDir: sourceRoot,
    outDir,
    newLine: ts.NewLineKind.LineFeed
  }, configPath);
  requireClean(parsed.errors);
  const relative = (filename: string) => path.relative(sourceRoot, filename).split(path.sep).join('/');
  const host = ts.createCompilerHost(parsed.options);
  const readSource = host.readFile;
  host.readFile = filename => {
    const source = readSource(filename);
    // The emitter preserves physical newlines inside multiline literals.
    return source?.includes('\r\n') && runtimePath(relative(filename)) ? source.replaceAll('\r\n', '\n') : source;
  };
  const program = ts.createProgram(parsed.fileNames, parsed.options, host);
  requireClean(ts.getPreEmitDiagnostics(program));
  const outputs = new Map<string, BuildOutput>(), maps = new Map<string, string>();
  const result = program.emit(undefined, (output, contents, _bom, _onError, inputs) => {
    if (inputs?.length !== 1) return;
    const source = relative(inputs[0].fileName);
    const target = runtimePath(source);
    if (!target) return;
    const emitted = path.relative(outDir, output).split(path.sep).join('/');
    if (emitted === target + '.map') { maps.set(target, contents); return; }
    if (!javascript.test(output)) return;
    if (emitted !== target) throw new Error(`Unexpected runtime output for ${source}: ${emitted}`);
    if (files && (!files.has(source) || files.has(target))) {
      throw new Error('Runtime output does not have an exclusive tracked TypeScript source: ' + source);
    }
    outputs.set(target, { source, contents });
  });
  requireClean(result.diagnostics);
  for (const target of expected) {
    if (!outputs.has(target)) throw new Error('Production TypeScript output was not emitted: ' + target);
  }
  verifyRelativeImports(ts, sourceRoot, outputs, files);
  for (const [filename, output] of outputs) {
    if (parsed.options.sourceMap || parsed.options.inlineSourceMap) output.contents = inlineRuntimeMap(output, maps.get(filename));
    await replaceOutput(destination, filename, output, temporaryDirectory);
  }
  return [...outputs.keys()].sort();
}

export async function runBuildCommand(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (args[0] === '--clean-stale') {
    await cleanStaleOutputs(await realpath(root));
    return;
  }
  const modules = await buildRuntime(root);
  console.log(`Built ${modules.length} TypeScript modules.`);
}

if (isCliEntry(import.meta)) await runBuildCommand();
