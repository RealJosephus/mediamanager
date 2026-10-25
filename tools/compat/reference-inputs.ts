import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { describeFile } from '../validation/inventory.ts';
import { assertValidationOutputChild, assertIsolatedOutput } from '../validation/paths.ts';

const contains = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
function resolveDestination(filename: string) {
  const suffix: string[] = [];
  let current = path.resolve(filename);
  while (!existsSync(current)) {
    suffix.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) throw new Error('Reference destination has no existing ancestor.');
    current = parent;
  }
  return path.resolve(realpathSync(current), ...suffix);
}

export function assertFreshReferenceOutput(destination: string, sources: readonly string[] = [], environment: NodeJS.ProcessEnv = process.env) {
  const output = resolveDestination(destination);
  for (const source of sources) {
    const resolved = realpathSync(source);
    if (contains(resolved, output) || contains(output, resolved)) throw new Error('Reference input and output directories must not overlap.');
  }
  assertValidationOutputChild(destination, environment);
  assertIsolatedOutput(destination, environment);
  if (existsSync(destination)) throw new Error('Reference output already exists.');
}

export async function captureReferenceInput(directory: string) {
  const identity = await describeFile(path.resolve(directory));
  if (!identity.available || identity.kind !== 'directory' || typeof identity.entriesSha256 !== 'string') {
    throw new Error('Reference input must be a readable directory without links.');
  }
  return { ...identity, available: true, entriesSha256: identity.entriesSha256 };
}

export async function verifyReferenceInput(directory: string, before: { entriesSha256: string }) {
  const after = await captureReferenceInput(directory);
  if (after.entriesSha256 !== before.entriesSha256) throw new Error('Reference input contents or file discovery changed.');
  return after;
}
