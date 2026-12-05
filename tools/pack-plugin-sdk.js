import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { buildRuntime } from './build.js';

// Keep workspace imports on the same physical runtime as the server. npm
// follows bundled dependencies inside this package when it assembles the tar.
const root = await realpath(path.join(import.meta.dirname, '..'));
const sdk = path.join(root, 'packages/plugin-sdk'), runtime = path.join(root, 'src');
const manifest = JSON.parse(await readFile(path.join(sdk, 'package.json'), 'utf8'));
const scope = path.join(sdk, 'node_modules/@mediamanager');
await mkdir(scope, { recursive: true });
const bundle = path.join(scope, 'server-runtime');
try { await symlink(runtime, bundle, process.platform === 'win32' ? 'junction' : 'dir'); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
if (await realpath(bundle) !== runtime) throw new Error('SDK runtime dependency does not resolve to this checkout.');
await buildRuntime(root);

const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
const outDir = path.join(root, 'node_modules/.sdk-declarations');
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, {
  noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: root, outDir, newLine: ts.NewLineKind.LineFeed,
});
const roots = Object.values(manifest.exports).map(entry => path.join(sdk, entry.replace(/\.js$/u, '.ts')));
const program = ts.createProgram(roots, parsed.options);
const outputs = new Map();
const emitted = program.emit(undefined, (filename, contents) => {
  const relative = path.relative(outDir, filename).split(path.sep).join('/');
  if (relative.startsWith('packages/plugin-sdk/')) outputs.set(path.join(root, relative), contents);
  else if (relative.startsWith('src/')) outputs.set(path.join(runtime, 'sdk-types', relative.slice(4)), contents);
});
const errors = [...(config.error ? [config.error] : []), ...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
if (errors.length) throw new Error(ts.formatDiagnostics(errors, {
  getCanonicalFileName: filename => filename, getCurrentDirectory: () => root, getNewLine: () => '\n',
}));
// Adjacent declarations resolve public JS subpaths in a standalone NodeNext
// project. Internal declarations have their own tree to keep relative imports
// within declarations even when the runtime's TypeScript sources also ship.
const types = path.join(runtime, 'sdk-types');
for (const [filename, declaration] of [...outputs]) {
  if (!filename.startsWith(types + path.sep)) continue;
  for (const { fileName: specifier } of ts.preProcessFile(declaration, true, true).importedFiles) {
    if (!specifier.startsWith('.') || !specifier.endsWith('.json')) continue;
    const target = path.resolve(path.dirname(filename), specifier);
    if (!target.startsWith(types + path.sep)) throw new Error('SDK declaration resource is outside its type tree.');
    outputs.set(target, await readFile(path.join(runtime, path.relative(types, target))));
  }
}
outputs.set(path.join(sdk, 'LICENSE'), await readFile(path.join(root, 'LICENSE'), 'utf8'));
for (const [filename, contents] of outputs) {
  await mkdir(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, contents, { flag: 'wx' });
  await rename(temporary, filename);
}
