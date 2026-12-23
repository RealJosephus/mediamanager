import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Response } from 'playwright';

export async function readRecoveryCode(started: Response, root: string, username: string) {
  const { Action, PinFile } = await started.json();
  assert.equal(Action, 'PinCode');
  assert.equal(path.dirname(PinFile), path.join(root, 'data'));
  assert.match(path.basename(PinFile), /^passwordreset[a-f0-9]{32}\.json$/iu);
  const { Pin, UserName } = JSON.parse(await readFile(PinFile, 'utf8'));
  assert.equal(UserName, username);
  assert.ok(typeof Pin === 'string' && Pin.length > 0);
  return { Pin, PinFile: String(PinFile) };
}
