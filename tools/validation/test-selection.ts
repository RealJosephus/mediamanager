import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runtimePath } from '../runtime-paths.ts';

// Fixture directories also contain MPEG transport streams with a .ts suffix.
function isTypeScriptTestSource(filename: string) {
  if (!filename.startsWith('tests/') || filename.includes('/node_modules/') || /\.d\.[cm]?ts$/u.test(filename)) return false;
  return /\.[cm]ts$/u.test(filename) || filename.endsWith('.ts') && !filename.includes('/fixtures/');
}

export function isValidationTypeScriptSource(filename: string) {
  if (/\.[cm]?ts$/u.test(filename) && runtimePath(filename) !== undefined) return true;
  return isTypeScriptTestSource(filename) || filename.startsWith('tools/')
    && /\.[cm]?ts$/u.test(filename) && !/\.d\.[cm]?ts$/u.test(filename)
    && !filename.startsWith('tools/release/source-materials/') && !filename.includes('/node_modules/');
}

export function isTestFile(filename: string) {
  return filename.startsWith('tests/') && !filename.includes('\\')
    && !filename.split('/').some(part => !part || part === '.' || part === '..')
    && (filename.endsWith('.test.js')
    || filename.endsWith('.test.ts') && isTypeScriptTestSource(filename));
}

export async function readTestSelection(filename: string | undefined, expectedSha256: string | undefined): Promise<{ files: string[], concurrency: number }> {
  if (typeof filename !== 'string' || !filename || !/^[a-f0-9]{64}$/u.test(expectedSha256 ?? '')) {
    throw new Error('The test selection file and SHA-256 are required.');
  }
  const bytes = await readFile(filename);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error('The test selection file changed before execution.');
  }
  const selection: unknown = JSON.parse(bytes.toString('utf8'));
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)
    || Object.keys(selection).length !== 2 || !('files' in selection) || !('concurrency' in selection)
    || !Array.isArray(selection.files) || selection.files.length === 0
    || selection.files.some(file => typeof file !== 'string' || !file)
    || new Set(selection.files).size !== selection.files.length
    || typeof selection.concurrency !== 'number' || !Number.isSafeInteger(selection.concurrency) || selection.concurrency < 1) {
    throw new Error('The test selection must contain its complete file list and positive concurrency.');
  }
  return { files: selection.files, concurrency: selection.concurrency };
}
