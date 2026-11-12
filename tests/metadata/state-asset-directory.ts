import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function temporaryStateDirectory(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'state-asset-boundaries-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('state-asset-boundaries-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}
