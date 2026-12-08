import path from 'node:path';
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { md5Guid } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { nativeGuid } from '../users/native.js';

export const skipperName = 'Intro Skipper';
export const skipperGuid = 'c83d86bb-a1e0-4c35-a113-e2101cf4ee6b';
export const skipperProvider = md5Guid('intro skipper');
export const skipperTypes = [5, 4, 2, 3, 1];
export const skipperFiles = ['introskipper-v2.db', 'introskipper.db', 'introskipper-cache.db'];

export type SkipperLayout = 'v2' | 'legacy';
export type AttachedSkipperLayout = SkipperLayout | 'unknown' | null;
type SkipperDatabase = Pick<DatabaseSync, 'prepare' | 'exec'>;
type TickValue = bigint | number | string;
export interface SkipperInterval { StartTicks: TickValue; EndTicks: TickValue }
export interface SkipperSegment extends SkipperInterval { Id: string; ItemId: string; Type: number }
interface NativeSkipperRow {
  id: string;
  item: string;
  type: number;
  start: bigint;
  end: bigint;
  active: boolean;
  legacy: boolean;
}
type SkipperReport = (kind: 'conflict' | 'origin-only', scope: 'item' | 'plugin', subject: string, field: string, detail: string) => unknown;

const guidExpr = (column: string) => `replace(lower(${column}), '-', '')`;
const normalizedGuid = (value: string) => value.replaceAll('-', '').toLowerCase();

function nativeInteger(value: SQLOutputValue): bigint {
  if (value === null) throw new TypeError('Cannot convert null to a BigInt');
  return BigInt(value instanceof Uint8Array ? String(value) : value);
}

function optionalNativeInteger(value: SQLOutputValue): bigint | null {
  if (value === null) return null;
  if (typeof value === 'number' && !Number.isInteger(value)) return null;
  try { return BigInt(value instanceof Uint8Array ? String(value) : value); }
  catch { return null; }
}

export async function hasNativeIntroSkipper(programData: string): Promise<boolean | null> {
  const plugins = path.join(programData, 'plugins');
  let entries: Dirent[];
  try {
    entries = await readdir(plugins, { withFileTypes: true });
  } catch (error) {
    if (failureProperty(error, 'code') === 'ENOENT') return null;
    throw error;
  }
  let installed = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(await readFile(path.join(plugins, entry.name, 'meta.json'), 'utf8'));
    } catch (error) {
      if (failureProperty(error, 'code') === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
    if (payload === null) throw new TypeError('Invalid Intro Skipper plugin metadata');
    const meta: Record<string, unknown> = Object(payload);
    if (String(meta.guid ?? meta.Guid ?? meta.id ?? '').toLowerCase() !== skipperGuid) continue;
    installed = true;
    const status = String(meta.status ?? meta.Status ?? 'Active').toLowerCase();
    if (['active', '0', 'restart', '1'].includes(status)) return true;
  }
  return installed ? false : null;
}

export async function companionFiles(directory: string): Promise<{ name: string; file: string }[]> {
  const result: { name: string; file: string }[] = [];
  for (const name of skipperFiles) {
    const file = path.join(directory, name);
    try {
      const info = await lstat(file);
      if (!info.isFile()) throw new Error('Expected a regular Intro Skipper database: ' + name);
      result.push({ name, file });
    } catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    }
  }
  return result;
}

const bigQuery = (db: SkipperDatabase, sql: string) => {
  const q = db.prepare(sql);
  q.setReadBigInts(true);
  return q;
};
const hasColumn = (db: SkipperDatabase, schema: string, table: string, name: string) =>
  db
    .prepare('PRAGMA ' + schema + '.table_info(' + table + ')')
    .all()
    .some((c) => c.name === name);
export function disabledSkipperItems(db: SkipperDatabase, layout: SkipperLayout, schema = 'main') {
  if (layout === 'v2') return db.prepare('SELECT ItemId FROM ' + schema + '.DisabledItems').iterate();
  if (hasColumn(db, schema, 'DbDisabledEpisode', 'EpisodeId'))
    return db.prepare('SELECT EpisodeId AS ItemId FROM ' + schema + '.DbDisabledEpisode').iterate();
  return [];
}
export function skipperLayout(db: SkipperDatabase, schema = 'main'): SkipperLayout | null {
  const columns = (table: string) =>
    new Set(
      db
        .prepare('PRAGMA ' + schema + '.table_info(' + table + ')')
        .all()
        .map((c) => c.name),
    );
  const has = (table: string, names: readonly string[]) => names.every((n) => columns(table).has(n));
  if (
    has('Segments', [
      'Id',
      'ItemId',
      'Type',
      'StartTicks',
      'EndTicks',
      'Source',
      'State',
      'ConfigHash',
      'UpdatedAt',
    ]) &&
    has('DisabledItems', ['ItemId'])
  )
    return 'v2';
  if (has('DbSegment', ['ItemId', 'Type', 'Start', 'End'])) return 'legacy';
  return null;
}

export function* skipperRows(db: SkipperDatabase, layout: SkipperLayout, schema = 'main'): Generator<NativeSkipperRow> {
  const legacyDisable =
    layout === 'legacy' &&
    hasColumn(db, schema, 'DbDisabledEpisode', 'EpisodeId') &&
    hasColumn(db, schema, 'DbSegment', 'IsUserProvided');
  const rows =
    layout === 'v2'
      ? bigQuery(
          db,
          'SELECT s.*, EXISTS(SELECT 1 FROM ' +
            schema +
            `.DisabledItems d WHERE ${guidExpr('d.ItemId')}=${guidExpr('s.ItemId')}) AS disabled FROM ` +
            schema +
            '.Segments s ORDER BY s.ItemId,s.Type,s.StartTicks',
        )
      : bigQuery(
          db,
          'SELECT s.*, ' +
            (legacyDisable
              ? '(s.IsUserProvided=0 AND EXISTS(SELECT 1 FROM ' +
                schema +
                `.DbDisabledEpisode d WHERE ${guidExpr('d.EpisodeId')}=${guidExpr('s.ItemId')}))`
              : '0') +
            ' AS disabled FROM ' +
            schema +
            '.DbSegment s ORDER BY upper(s.ItemId),s.Type,s.Start',
        );
  let previousItem: string | undefined, previousType: number | undefined;
  for (const r of rows.iterate()) {
    if (r.Type == null) continue;
    const type = skipperTypes[Number(r.Type)];
    if (!type) continue;
    const item = nativeGuid(r.ItemId);
    let start: bigint, end: bigint;
    if (layout === 'v2') {
      const parsedStart = optionalNativeInteger(r.StartTicks);
      const parsedEnd = optionalNativeInteger(r.EndTicks);
      if (parsedStart === null || parsedEnd === null) continue;
      start = parsedStart;
      end = parsedEnd;
    } else {
      // The legacy provider casts seconds * TicksPerSecond to Int64 (truncation).
      if (r.Start == null || r.End == null) continue;
      const startSeconds = Number(r.Start), endSeconds = Number(r.End);
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
      const startTicksNum = Math.trunc(startSeconds * 1e7), endTicksNum = Math.trunc(endSeconds * 1e7);
      if (!Number.isSafeInteger(startTicksNum) || !Number.isSafeInteger(endTicksNum)) continue;
      start = BigInt(startTicksNum);
      end = BigInt(endTicksNum);
    }
    if (start < 0n || end <= start) continue;
    const id = layout === 'v2' ? nativeGuid(r.Id) : nativeGuid(md5Guid([item, type, start, end].join('/')));
    const active =
      layout === 'v2'
        ? nativeInteger(r.State ?? -1) === 0n && (nativeInteger(r.Source ?? -1) === 5n || !r.disabled)
        : !r.disabled && (type === 1 || item !== previousItem || type !== previousType);
    if (active) {
      previousItem = item;
      previousType = type;
    }
    yield { id, item, type, start, end, active, legacy: layout === 'legacy' };
  }
}

// The callers own a stopped working copy. Only the plugin's projection in the
// Jellyfin database is refreshed. Other providers never participate.
export function projectSkipper(db: SkipperDatabase, layout: SkipperLayout, report: SkipperReport): void {
  db.exec(
    'CREATE TEMP TABLE skipper_projection(norm_id TEXT PRIMARY KEY,id TEXT NOT NULL,norm_item TEXT NOT NULL,item TEXT,type INTEGER,start INTEGER,end INTEGER,existing_id TEXT,foreign_owner INTEGER NOT NULL DEFAULT 0)',
  );
  try {
    const insert = db.prepare('INSERT OR IGNORE INTO temp.skipper_projection(norm_id,id,norm_item,item,type,start,end) VALUES(?,?,?,?,?,?,?)');
    const legacyId = db.prepare(
      `SELECT Id FROM MediaSegments WHERE ${guidExpr('ItemId')}=? AND Type=? AND StartTicks=? AND EndTicks=? AND SegmentProviderId=? ORDER BY rowid LIMIT 1`,
    );
    for (const r of skipperRows(db, layout, 'skipper'))
      if (r.active) {
        const matched = r.legacy ? legacyId.get(normalizedGuid(r.item), r.type, r.start, r.end, skipperProvider)?.Id : undefined;
        const id = typeof matched === 'string' && matched ? matched : r.id;
        insert.run(normalizedGuid(id), id, normalizedGuid(r.item), r.item, r.type, r.start, r.end);
      }
    db.prepare(
      `DELETE FROM MediaSegments WHERE SegmentProviderId=? AND Type IN (1,2,3,4,5) AND NOT EXISTS(SELECT 1 FROM temp.skipper_projection p WHERE p.norm_id=${guidExpr('MediaSegments.Id')})`,
    ).run(skipperProvider);
    // Keep the stored primary key spelling and reserve ids held by any other provider.
    db.prepare(`UPDATE temp.skipper_projection AS p SET existing_id=matches.existing_id, foreign_owner=matches.foreign_owner
      FROM (SELECT p.norm_id, COALESCE(
        MIN(s.Id COLLATE BINARY) FILTER (WHERE s.SegmentProviderId=? AND s.Id COLLATE BINARY=p.id),
        MIN(s.Id COLLATE BINARY) FILTER (WHERE s.SegmentProviderId=?)) AS existing_id,
        MAX(s.SegmentProviderId IS NOT ?) AS foreign_owner
        FROM MediaSegments s CROSS JOIN temp.skipper_projection p WHERE p.norm_id=${guidExpr('s.Id')} GROUP BY p.norm_id) matches
      WHERE p.norm_id=matches.norm_id`).run(skipperProvider, skipperProvider, skipperProvider);
    const foreign = db.prepare('SELECT item FROM temp.skipper_projection WHERE foreign_owner=1 ORDER BY id').iterate();
    for (const row of foreign) {
      if (typeof row.item !== 'string') throw new TypeError('Intro Skipper projection returned an invalid item');
      report(
        'conflict',
        'item',
        row.item,
        'IntroSkipper',
        'segment identity already belongs to another provider',
      );
    }
    db.prepare(`INSERT INTO MediaSegments(Id,ItemId,Type,StartTicks,EndTicks,SegmentProviderId)
      SELECT COALESCE(p.existing_id,p.id),b.Id,p.type,p.start,p.end,?
      FROM temp.skipper_projection p JOIN BaseItems b ON p.norm_item=${guidExpr('b.Id')} WHERE p.foreign_owner=0
      ON CONFLICT(Id) DO UPDATE SET ItemId=excluded.ItemId,Type=excluded.Type,StartTicks=excluded.StartTicks,EndTicks=excluded.EndTicks
      WHERE MediaSegments.SegmentProviderId=excluded.SegmentProviderId
        AND (MediaSegments.ItemId,MediaSegments.Type,MediaSegments.StartTicks,MediaSegments.EndTicks)
          IS NOT (excluded.ItemId,excluded.Type,excluded.StartTicks,excluded.EndTicks)`).run(skipperProvider);
  } finally {
    db.exec('DROP TABLE temp.skipper_projection');
  }
}

export async function attachSkipper(db: SkipperDatabase, instance: string, report: SkipperReport): Promise<AttachedSkipperLayout> {
  const files = await companionFiles(path.join(instance, 'data/data/introskipper'));
  const file = files.find((f) => f.name !== 'introskipper-cache.db');
  if (!file) return null;
  db.prepare('ATTACH DATABASE ? AS skipper').run(file.file);
  const layout = skipperLayout(db, 'skipper');
  if (!layout) report('origin-only', 'plugin', skipperName, 'database', 'unknown plugin schema retained');
  return layout ?? 'unknown';
}

export function blocksSkipperAddition(db: SkipperDatabase, layout: AttachedSkipperLayout | undefined,
  item: string, type: number, value: { StartTicks: TickValue; EndTicks: TickValue | null }): boolean {
  if (layout === 'unknown') return true;
  const normItem = normalizedGuid(item);
  if (layout === 'legacy')
    return (
      hasColumn(db, 'skipper', 'DbDisabledEpisode', 'EpisodeId') &&
      Boolean(
        db.prepare(`SELECT 1 FROM skipper.DbDisabledEpisode WHERE ${guidExpr('EpisodeId')}=?`).get(normItem),
      )
    );
  if (layout !== 'v2') return false;
  if (db.prepare(`SELECT 1 FROM skipper.DisabledItems WHERE ${guidExpr('ItemId')}=?`).get(normItem)) return true;
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM skipper.Segments WHERE ${guidExpr('ItemId')}=? AND Type=? AND State=1 AND StartTicks<? AND EndTicks>?`,
      )
      .get(normItem, skipperTypes.indexOf(type), nativeInteger(value.EndTicks), BigInt(value.StartTicks)),
  );
}

function legacySeconds(start: TickValue | null, end: TickValue | null): [number, number] | null {
  if (start == null || end == null) return null;
  const startBig = BigInt(start), endBig = BigInt(end);
  const startNum = Number(startBig), endNum = Number(endBig);
  if (!Number.isSafeInteger(startNum) || !Number.isSafeInteger(endNum)) return null;
  const seconds: [number, number] = [startNum / 1e7, endNum / 1e7];
  return [startBig, endBig].every((ticks, i) => BigInt(Math.trunc(seconds[i] * 1e7)) === ticks) ? seconds : null;
}

function queueProjection(db: SkipperDatabase, item: SQLInputValue): void {
  if (db.prepare("SELECT 1 FROM skipper.sqlite_schema WHERE name='ProjectionQueue'").get())
    db.prepare(
      'INSERT INTO skipper.ProjectionQueue(ItemId,Version,AttemptCount) VALUES(?,1,0) ON CONFLICT(ItemId) DO UPDATE SET Version=Version+1,AttemptCount=0,NextAttemptAt=NULL,Failure=NULL',
    ).run(item);
}

// An externally supplied interval is an explicit edit. Give it the same
// protection and identity as an edit made in the native plugin's editor.
export function addSkipperMarker(db: SkipperDatabase, layout: AttachedSkipperLayout, id: string,
  item: string, type: number, start: TickValue, end: TickValue): boolean {
  const mode = skipperTypes.indexOf(type);
  if (layout === 'legacy') {
    const seconds = legacySeconds(start, end);
    if (!seconds) return false;
    const fields = ['ItemId', 'Type', 'Start', 'End'],
      values = [item, mode, ...seconds];
    if (hasColumn(db, 'skipper', 'DbSegment', 'IsUserProvided')) {
      fields.push('IsUserProvided');
      values.push(1);
    }
    if (hasColumn(db, 'skipper', 'DbSegment', 'ConfigHash')) {
      fields.push('ConfigHash');
      values.push('');
    }
    db.prepare(
      'INSERT INTO skipper.DbSegment(' +
        fields.join(',') +
        ') VALUES(' +
        fields.map(() => '?').join(',') +
        ')',
    ).run(...values);
    return true;
  }
  if (layout !== 'v2' || !hasColumn(db, 'skipper', 'Segments', 'CreatedAt')) return false;
  const now = new Date().toISOString().replace('T', ' ').replace('Z', '');
  db.prepare(
    "INSERT INTO skipper.Segments(Id,ItemId,Type,StartTicks,EndTicks,Source,State,ConfigHash,CreatedAt,UpdatedAt) VALUES(?,?,?,?,?,5,0,'',?,?)",
  ).run(id, item, mode, start, end, now, now);
  queueProjection(db, item);
  return true;
}

export function updateSkipperMarker(db: SkipperDatabase, layout: SkipperLayout,
  segment: SkipperSegment, value: SkipperInterval | null | undefined, report: SkipperReport): boolean {
  const mode = skipperTypes.indexOf(segment.Type);
  const reject = (reason: string) => {
    report('conflict', 'item', segment.ItemId, 'IntroSkipper', reason);
    return false;
  };
  const timing = value ? { start: BigInt(value.StartTicks), end: BigInt(value.EndTicks) } : null;
  if (layout === 'legacy') {
    const match =
      ` WHERE ${guidExpr('ItemId')}=? AND Type=? AND CAST(Start*10000000 AS INTEGER)=? AND CAST(End*10000000 AS INTEGER)=?`;
    const args = [normalizedGuid(segment.ItemId), mode, segment.StartTicks, segment.EndTicks];
    const count = db.prepare('SELECT COUNT(*) n FROM skipper.DbSegment' + match).get(...args);
    if (!count) throw new TypeError('Intro Skipper did not return a segment count');
    if (count.n !== 1)
      return reject('legacy native segment is ambiguous');
    if (timing) {
      const seconds = legacySeconds(timing.start, timing.end);
      if (!seconds) return reject('legacy seconds cannot retain those ticks');
      const manual = hasColumn(db, 'skipper', 'DbSegment', 'IsUserProvided') ? ',IsUserProvided=1' : '';
      db.prepare('UPDATE skipper.DbSegment SET Start=?,End=?' + manual + match).run(...seconds, ...args);
    } else db.prepare('DELETE FROM skipper.DbSegment' + match).run(...args);
    return true;
  }
  const current = bigQuery(db, `SELECT * FROM skipper.Segments WHERE ${guidExpr('Id')}=? AND State=0`).get(
    normalizedGuid(segment.Id),
  );
  if (!current || nativeInteger(current.StartTicks) !== BigInt(segment.StartTicks) || nativeInteger(current.EndTicks) !== BigInt(segment.EndTicks))
    return reject('native segment changed');
  const now = new Date().toISOString().replace('T', ' ').replace('Z', '');
  if (timing) {
    const { start, end } = timing;
    const occupied = db
      .prepare(
        `SELECT 1 FROM skipper.Segments WHERE ${guidExpr('ItemId')}=? AND Type=? AND StartTicks=? AND EndTicks=? AND ${guidExpr('Id')}<>?`,
      )
      .get(normalizedGuid(String(current.ItemId)), mode, start, end, normalizedGuid(String(current.Id)));
    if (occupied) return reject('a native segment or suppression already occupies the requested range');
    db.prepare(
      "UPDATE skipper.Segments SET StartTicks=?,EndTicks=?,Source=5,ConfigHash='',UpdatedAt=? WHERE Id=?",
    ).run(start, end, now, current.Id);
  } else if (current.Source === 5n) db.prepare('DELETE FROM skipper.Segments WHERE Id=?').run(current.Id);
  else db.prepare('UPDATE skipper.Segments SET State=1,UpdatedAt=? WHERE Id=?').run(now, current.Id);
  if (!timing && db.prepare("SELECT 1 FROM skipper.sqlite_schema WHERE name='AnalyzedItems'").get())
    db.prepare(`DELETE FROM skipper.AnalyzedItems WHERE ${guidExpr('ItemId')}=? AND Type=?`).run(normalizedGuid(String(current.ItemId)), mode);
  queueProjection(db, current.ItemId);
  return true;
}
