import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { quoteIdentifier } from '../database/model.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { identityPathStyle } from '../storage/uri.js';
import { assetIdentity, assetMounts, companionSubtitle, mountedAsset, reviewedLibraries, type LibraryReview } from './mounted-asset.js';

export class MissingJellyfinAsset extends Error {
  readonly reference?: string;
  constructor(message: string, value?: string) {
    super(message);
    // The local administrator can use the library path to distinguish two
    // different poster.jpg files. Never expose a URL, query or control code.
    if (value && value.length <= 2048 && identityPathStyle(value) !== 'uri' &&
        !/[\u0000-\u001f\u007f?#@]|:\/\//u.test(value)) this.reference = value;
  }
}

type Roots = {
  metadata: string; metadataIdentity: string;
  programData: string; programDataIdentity: string;
  folders: readonly LibraryReview[];
};

function references(schema?: string) {
  const prefix = schema ? quoteIdentifier(schema) + '.' : '';
  // First SELECT fixes the type of the nullable byte columns in PostgreSQL.
  return `SELECT 'external stream' AS kind, s."Path" AS file, b."Path" AS media, s."Codec" AS codec
    FROM ${prefix}"MediaStreamInfos" s LEFT JOIN ${prefix}"BaseItems" b ON s."ItemId"=b."Id" WHERE s."IsExternal"
    UNION ALL SELECT 'image', i."Path", b."Path", NULL
    FROM ${prefix}"BaseItemImageInfos" i LEFT JOIN ${prefix}"BaseItems" b ON i."ItemId"=b."Id"
    UNION ALL SELECT 'chapter', c."ImagePath", b."Path", NULL
    FROM ${prefix}"Chapters" c LEFT JOIN ${prefix}"BaseItems" b ON c."ItemId"=b."Id" WHERE c."ImagePath" IS NOT NULL
    UNION ALL SELECT 'user image', "Path", NULL, NULL FROM ${prefix}"ImageInfos"`;
}

// Keep the scan bounded even for a very large library. Only ask the OS about
// files under operator-approved roots, never a network path supplied by a row.
function reviewer(roots: Roots, inode?: { dev: bigint; ino: bigint }) {
  const { metadata, programData, folders } = roots;
  const mounts = assetMounts([
    { identityRoot: roots.metadataIdentity, root: metadata },
    { identityRoot: metadata, root: metadata },
    { identityRoot: roots.programDataIdentity, root: programData },
    { identityRoot: programData, root: programData },
    ...reviewedLibraries(folders),
  ]);
  return async (rows: Iterable<Record<string, unknown>>) => {
    for (const row of rows) {
      if (row.file == null || row.file === '') continue;
      if (typeof row.file !== 'string') throw new MissingJellyfinAsset('Invalid Jellyfin asset path.');
      for (const value of row.kind === 'image' ? row.file.split('|') : [row.file]) {
        if (!value || /^(?:https?:\/\/|data:)/iu.test(value)) continue;
        const missing = (file = value) => new MissingJellyfinAsset('Check the original Jellyfin ' + row.kind + ' file: ' + file, file);
        const token = /^%(MetadataPath|AppDataPath)%[\\/](.*)$/iu.exec(value);
        let identity = assetIdentity(row.media, value);
        if (token) {
          const parts = token[2].split(/[\\/]/u);
          if (parts.some(part => !part || part === '.' || part === '..' || /[:\0]/u.test(part))) throw missing();
          identity = path.join(token[1].toLowerCase() === 'metadatapath' ? metadata : path.join(programData, 'data'), ...parts);
        }
        const stream = row.kind === 'external stream' ? { Codec: row.codec } : undefined;
        const status = await mountedAsset(mounts, identity, stream, inode);
        if (status !== 'mounted') {
          const file = token ? value : identity;
          throw missing(status === 'unpaired' && stream ? companionSubtitle(file, stream) ?? file : file);
        }
      }
    }
  };
}

export async function verifyJellyfinAssets(filename: string, roots: Roots) {
  const review = reviewer(roots, await lstat(filename, { bigint: true }));
  const db = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
    await review(db.prepare(references()).iterate());
  } finally { db.close(); }
}

// Fail before allocating the returned SQLite file. The cursor is local to
// this read-only transaction and closes on success and on rollback.
export async function verifyPostgresAssets(database: PostgresDatabase, roots: Roots) {
  const review = reviewer(roots);
  const text = (value: unknown) => value == null ? null : decodeNativeTextBytes(value);
  await database.transaction(async db => {
    await db.client.query('DECLARE handoff_files NO SCROLL CURSOR FOR ' + references(db.schemaName));
    for (;;) {
      const { rows } = await db.client.query('FETCH FORWARD 512 FROM handoff_files');
      if (!rows.length) break;
      await review(rows.map(row => ({ kind: row.kind, file: text(row.file), media: text(row.media), codec: text(row.codec) })));
    }
  }, { readOnly: true, isolation: 'repeatable-read' });
}
