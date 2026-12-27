import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { failureProperty } from './operation-failure.js';

/** Replace a credential-bearing file only after the new contents reach disk. */
export async function writePrivateJson(filename: string, value: unknown) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); } finally { await file.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, filename); break; }
      catch (error) {
        if (process.platform !== 'win32') throw error;
        const code = failureProperty(error, 'code');
        if ((code !== 'EPERM' && code !== 'EACCES') || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}
