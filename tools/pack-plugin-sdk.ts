import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import manifest from '../packages/plugin-sdk/package.json' with { type: 'json' };
import { buildRuntime, writeBuildOutput } from './build.ts';
import { gitCommand } from './release/materials.ts';
import { withRuntimePaths } from './runtime-paths.ts';

// Keep workspace imports on the same physical runtime as the server. npm
// follows bundled dependencies inside this package when it assembles the tar.
const root = await realpath(path.join(import.meta.dirname, '..'));
const sdk = path.join(root, 'packages/plugin-sdk'), runtime = path.join(root, 'src');
const tracked = (await gitCommand(['ls-files', '-z'], { cwd: root })).split('\0').filter(Boolean);
const scope = path.join(sdk, 'node_modules/@mediamanager');
await mkdir(scope, { recursive: true });
const bundle = path.join(scope, 'server-runtime');
try { await symlink(runtime, bundle, process.platform === 'win32' ? 'junction' : 'dir'); }
catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
if (await realpath(bundle) !== runtime) throw new Error('SDK runtime dependency does not resolve to this checkout.');
const outDir = path.join(root, 'node_modules/.sdk-declarations');
await mkdir(outDir, { recursive: true });
await buildRuntime(root, { tracked, temporaryDirectory: outDir });

const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, {
  noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: root, outDir, newLine: ts.NewLineKind.LineFeed,
});
const roots = Object.values(manifest.exports).map(entry => path.join(sdk, entry.replace(/\.js$/u, '.ts')));
const program = ts.createProgram(roots, parsed.options);
const declarations = new Map<string, string>();
const emitted = program.emit(undefined, (filename, contents) => {
  const relative = path.relative(outDir, filename).split(path.sep).join('/');
  if (relative.startsWith('packages/plugin-sdk/')) declarations.set(path.join(root, relative), contents);
  else if (relative.startsWith('src/')) declarations.set(path.join(runtime, 'sdk-types', relative.slice(4)), contents);
});
const errors = [...(config.error ? [config.error] : []), ...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
if (errors.length) throw new Error(ts.formatDiagnostics(errors, {
  getCanonicalFileName: filename => filename, getCurrentDirectory: () => root, getNewLine: () => '\n',
}));
// Adjacent declarations resolve public JS subpaths in a standalone NodeNext
// project. Internal declarations have their own tree to keep relative imports
// within declarations even when the runtime's TypeScript sources also ship.
const types = path.join(runtime, 'sdk-types');
const outputs = new Map<string, string | Buffer>(declarations);
for (const [filename, declaration] of declarations) {
  if (!filename.startsWith(types + path.sep)) continue;
  for (const { fileName: specifier } of ts.preProcessFile(declaration, true, true).importedFiles) {
    if (!specifier.startsWith('.') || !specifier.endsWith('.json')) continue;
    const target = path.resolve(path.dirname(filename), specifier);
    if (!target.startsWith(types + path.sep)) throw new Error('SDK declaration resource is outside its type tree.');
    outputs.set(target, await readFile(path.join(runtime, path.relative(types, target))));
  }
}
outputs.set(path.join(sdk, 'LICENSE'), await readFile(path.join(root, 'LICENSE'), 'utf8'));
// The runtime ships the JPEG and shaping source archives next to their modules.
// Supply the archive decoder sources and the recipes used to build all three.
const materials = ['LICENSE', 'package.json', 'package-lock.json', 'tsconfig.json', 'plugins', 'packages/plugin-sdk',
  'tools/build.ts', 'tools/cli-entry.ts', 'tools/runtime-paths.ts', 'tools/pack-plugin-sdk.ts', 'tools/owned-process.js', 'tools/owned-process.ts',
  'tools/release/materials.ts', 'tools/release/license-texts.ts', 'tools/README-archive-codec.md',
  'tools/build-archive-codec.mjs', 'tools/build-archive-codec.mts', 'tools/archive-codec-sources.json', 'tools/archive-codec-zlib.patch',
  'tools/ci/build-harfbuzz.py', 'tools/images/build-jpeg-codec.py', 'tools/images/smoke-jpeg-codec.mjs', 'tools/images/smoke-jpeg-codec.mts',
  '.github/workflows/build-harfbuzz.yml', '.github/workflows/build-jpeg-codec.yml',
  'tests/storage/fixtures/archive-codec-current'];
const sourceArchive = path.join(sdk, 'build-sources.tar.gz');
const allowed = new Set([...withRuntimePaths(tracked).map(name => path.join(root, name)), ...outputs.keys(), sourceArchive]);
const obsolete: string[] = [];
async function checkMembers(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (filename === path.join(sdk, 'node_modules')) continue; // Only the verified runtime above is bundled by npm.
    if (entry.isDirectory()) { await checkMembers(filename); continue; }
    if (entry.isFile()) {
      if (allowed.has(filename)) continue;
      // These ignored paths are reserved for the declaration emitter and its copied JSON resources.
      if ((filename.startsWith(sdk + path.sep) && filename.endsWith('.d.ts')) ||
          (filename.startsWith(types + path.sep) && (filename.endsWith('.d.ts') || filename.endsWith('.json')))) {
        obsolete.push(filename);
        continue;
      }
    }
    throw new Error('Unexpected SDK package input: ' + path.relative(root, filename));
  }
}
await checkMembers(runtime);
await checkMembers(sdk);
await gitCommand(['diff', '--quiet', 'HEAD', '--', ...materials], { cwd: root });
const staging = await mkdtemp(path.join(tmpdir(), 'mediamanager-sdk-sources-'));
try {
  const archive = path.join(staging, 'sources.tar.gz');
  await gitCommand(['archive', '--format=tar.gz', '--output=' + archive, 'HEAD', '--', ...materials], { cwd: root });
  outputs.set(sourceArchive, await readFile(archive));
} finally {
  await rm(staging, { recursive: true, force: true });
}
for (const [filename, contents] of outputs) {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeBuildOutput(filename, contents, outDir);
}
for (const filename of obsolete) await rm(filename, { force: true });
