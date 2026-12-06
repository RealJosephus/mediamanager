import { readdir, readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidationTypeScriptSource } from './validation/test-selection.ts';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skippedDirectories = new Set(['node_modules', 'tools/release/source-materials']);
const files: string[] = [];

async function collect(relativeDirectory: string, required = false) {
  let entries;
  try { entries = await readdir(path.join(repositoryRoot, relativeDirectory), { withFileTypes: true }); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && !required) return; throw error; }
  for (const entry of entries) {
    const relative = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (skippedDirectories.has(entry.name) || skippedDirectories.has(relative)) continue;
      await collect(relative, false);
    } else if (/\.(?:js|mjs|cjs)$/u.test(entry.name) || isValidationTypeScriptSource(relative)) {
      files.push(path.join(repositoryRoot, relative));
    }
  }
}

async function checkFile(filename: string) {
  let source: string | undefined;
  if (/\.[cm]?ts$/u.test(filename)) {
    try { source = stripTypeScriptTypes(await readFile(filename, 'utf8')); }
    catch (error) { console.error(filename, error); return 1; }
  }
  const args = source === undefined ? ['--check', filename]
    : ['--input-type=' + (filename.endsWith('.cts') ? 'commonjs' : 'module'), '--check', '-'];
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0 && source !== undefined) console.error(filename);
      resolve(code ?? 1);
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(source);
  });
}

for (const directory of ['src', 'plugins', 'packages', 'tools', 'tests']) {
  await collect(directory, true);
}
if (!files.length) throw new Error('Repository syntax check discovered zero executable source files.');
let index = 0;
const concurrency = Math.max(1, Math.min(16, availableParallelism()));
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (;;) {
    const next = index++;
    if (next >= files.length) return;
    if (await checkFile(files[next]) !== 0) process.exitCode = 1;
  }
}));
