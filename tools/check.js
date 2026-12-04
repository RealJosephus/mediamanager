import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skippedDirectories = new Set(['node_modules', 'tools/release/source-materials']);
const files = [];

async function collect(relativeDirectory, required = false) {
  let entries;
  try { entries = await readdir(path.join(repositoryRoot, relativeDirectory), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT' && !required) return; throw error; }
  for (const entry of entries) {
    const relative = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (skippedDirectories.has(entry.name) || skippedDirectories.has(relative)) continue;
      await collect(relative, false);
    } else if (/\.(?:js|mjs|cjs)$/u.test(entry.name)) {
      files.push(path.join(repositoryRoot, relative));
    }
  }
}

function checkFile(filename) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', filename], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
}

for (const [directory, required] of [['src', true], ['plugins', true], ['packages', true], ['tools', true], ['tests', true]]) {
  await collect(directory, required);
}
if (!files.length) throw new Error('Repository syntax check discovered zero JavaScript files.');
let index = 0;
const concurrency = Math.max(1, Math.min(16, availableParallelism()));
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (;;) {
    const next = index++;
    if (next >= files.length) return;
    if (await checkFile(files[next]) !== 0) process.exitCode = 1;
  }
}));
