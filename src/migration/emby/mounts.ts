import path from 'node:path';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { failureProperty } from '../../core/operation-failure.js';
import { parseLibraryOptions } from '../../library/options.js';
import { canonicalIdentityRoot, canonicalPortableMountContract } from '../../storage/portable-mount-contract.js';
import type { PortableMount } from '../../storage/portable-mount-contract.js';
import { ordinalIgnoreCaseKey } from '../../storage/ordinal-comparer.js';
import { identityPathStyle } from '../../storage/uri.js';
import { exists } from './files.js';
import { stoppedEmbyReader } from './handoff.js';

export const savedMounts = (root: string) => path.join(root, 'config', 'mediamanager-mounts.json');
export async function embyLibraryMounts(root: string) {
  const libraries = path.join(root, 'root', 'default'),
    mounts = new Map<string, PortableMount>();
  const paths: unknown[] = [];
  const reader = await stoppedEmbyReader(root, true);
  const db = new DatabaseSync(reader.library, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    for (const row of db
      .prepare(
        "SELECT e.Value FROM ItemExtradata e JOIN ItemExtradataTypes t ON t.ExtradataTypeId=e.ExtradataTypeId WHERE t.Name='LibraryOptions'",
      )
      .iterate()) {
      const options: unknown = JSON.parse(String(row.Value));
      if (options === null) throw new TypeError('Emby library options are missing');
      const infos = failureProperty(options, 'PathInfos');
      if (infos == null) continue;
      if (!Array.isArray(infos) && typeof infos !== 'string') throw new TypeError('Emby library PathInfos is not iterable');
      paths.push(...infos);
    }
  } finally {
    db.close();
    await reader.verify();
  }
  if (await exists(libraries)) {
    for (const entry of await readdir(libraries, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const options = path.join(libraries, entry.name, 'options.xml');
      if (!(await exists(options))) continue;
      const library = parseLibraryOptions(decodeConfigurationXml(await readFile(options)));
      paths.push(...(library.PathInfos ?? []));
    }
  }
  for (const info of paths) {
    const identityRoot = failureProperty(info, 'Path');
    if (typeof identityRoot !== 'string' || !identityRoot) continue;
    const pathStyle = identityPathStyle(identityRoot);
    if (pathStyle === 'uri') continue;
    const windows = pathStyle === 'windows';
    if (!(windows ? path.win32 : path.posix).isAbsolute(identityRoot)) continue;
    const normalized = canonicalIdentityRoot(identityRoot, pathStyle);
    const key = windows ? ordinalIgnoreCaseKey(normalized) : normalized;
    if (mounts.has(key)) continue;
    const hash = createHash('sha256').update(identityRoot).digest('hex').slice(0, 14);
    mounts.set(key, {
      mountId: 'library-' + hash,
      identityRoot,
      accessRoot: '/media/' + hash,
      pathStyle,
      caseSensitive: !windows,
      returnPolicy: 'required',
    });
  }
  return canonicalPortableMountContract({ mounts: [...mounts.values()] });
}
