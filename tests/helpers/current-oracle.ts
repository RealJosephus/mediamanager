import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { repositoryRoot, validationOutputRoot } from '../../tools/validation/paths.ts';

const recordings = new Map<string, ReturnType<typeof record>>();

async function record({ label, project, input, environment }: { label: string; project: unknown; input: string; environment: NodeJS.ProcessEnv }) {
  const root = path.join(validationOutputRoot(environment), `${label}-${randomUUID()}`);
  const nativeRoot = path.join(root, 'native');
  const inputFilename = path.resolve(repositoryRoot, input);
  await mkdir(root, { recursive: true });
  await recordOracle({ project: project as string, output: nativeRoot, args: [inputFilename, '{output}/native.json'], environment });
  const [inputBytes, nativeBytes] = await Promise.all([
    readFile(inputFilename), readFile(path.join(nativeRoot, 'native.json')),
  ]);
  return { inputBytes, input: JSON.parse(inputBytes.toString('utf8')), native: JSON.parse(nativeBytes.toString('utf8')) };
}

export function recordCurrentOracleOnce({ owner, label, project, input, environment = process.env }: { owner: string; label: string; project: string; input: string; environment?: NodeJS.ProcessEnv }) {
  if (typeof owner !== 'string' || !owner || !/^[a-z0-9-]+$/u.test(label)) {
    throw new TypeError('A current Oracle recording requires an owner and a lowercase label.');
  }
  const key = `${owner}\0${label}`;
  if (!recordings.has(key)) recordings.set(key, record({ label, project, input, environment }));
  return recordings.get(key)!;
}
