import { nativeGuid, wireGuid } from '@mediamanager/plugin-sdk/users/native';
import { escapeXml, XmlError } from '@mediamanager/plugin-sdk/core/xml';
import { isXmlLocalName } from '@mediamanager/plugin-sdk/core/xml-stream';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { failureProperty, operationFailure } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { MetadataPerson } from '@mediamanager/plugin-sdk/metadata/contract';
import type { ExactInteger } from '@mediamanager/plugin-sdk/storage/range';

import { localXmlBufferSize } from '@mediamanager/plugin-sdk/metadata/local-xml-sinks';
export const localXmlPageSize = 128;
export { localXmlBufferSize } from '@mediamanager/plugin-sdk/metadata/local-xml-sinks';
const zeroGuid = '00000000-0000-0000-0000-000000000000';
const mediaTypes = ['Unknown', 'Video', 'Audio', 'Photo', 'Book'];
export interface LocalXmlWriteItem {
  Type?: string | null;
  NativeType?: string | null;
  OfficialRating?: unknown;
  DateCreated?: unknown;
  IsLocked?: unknown;
  LockedFields?: unknown;
  CriticRating?: unknown;
  Overview?: unknown;
  OriginalTitle?: unknown;
  CustomRating?: unknown;
  Name?: unknown;
  ForcedSortName?: unknown;
  PremiereDate?: unknown;
  EndDate?: unknown;
  RemoteTrailers?: unknown;
  ProductionLocations?: unknown;
  DisplayOrder?: unknown;
  CommunityRating?: unknown;
  ProductionYear?: unknown;
  AspectRatio?: unknown;
  PreferredMetadataLanguage?: unknown;
  PreferredMetadataCountryCode?: unknown;
  RunTimeTicks?: ExactInteger | boolean | null;
  ProviderIds?: Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown> | null;
  Tagline?: unknown;
  Genres?: unknown;
  Studios?: unknown;
  Tags?: unknown;
  OwnerUserId?: unknown;
  Shares?: readonly { UserId?: unknown; CanEdit?: unknown }[] | null;
  PlaylistMediaType?: unknown;
}
export interface LocalXmlSink { write(bytes: Uint8Array): unknown }
type XmlLinkPath = { Path?: unknown };
export interface LocalXmlLinkSnapshot {
  manualCount: ExactInteger;
  pages(options: { limit: number }): AsyncIterable<readonly XmlLinkPath[]> | Iterable<readonly XmlLinkPath[]>;
  close(): unknown;
}
type XmlPeople = readonly (MetadataPerson | null | undefined)[];
export interface LocalXmlStreamContext<Item extends LocalXmlWriteItem = LocalXmlWriteItem> {
  newLine?: string | null;
  playlistFile?: boolean | null;
  prepareLinkedXmlItems?(item: Item, options: { pageSize: number }): LocalXmlLinkSnapshot | PromiseLike<LocalXmlLinkSnapshot>;
  getPeople?(item: Item): XmlPeople | PromiseLike<XmlPeople>;
  people?: XmlPeople | null;
}
interface XmlFrame { name: string; pending: boolean; children: boolean; text: boolean }
function values<Value>(value: readonly Value[] | null | undefined): readonly Value[];
function values(value: unknown): readonly unknown[];
function values(value: unknown): readonly unknown[] { return Array.isArray(value) ? value : []; }
export const localXmlType = (item: LocalXmlWriteItem | null | undefined) => String(item?.Type ?? item?.NativeType ?? '').split('.').at(-1);

function localDate(value: unknown, dateOnly = false) {
  const source = value instanceof Date ? value : new Date(String(value).replace(' ', 'T')
    + (/Z$|[+-]\d\d:\d\d$/u.test(String(value)) ? '' : 'Z'));
  if (!Number.isFinite(source.valueOf())) throw new RangeError(`Invalid local XML date: ${value}`);
  const two = (entry: number) => String(entry).padStart(2, '0');
  return dateOnly ? `${String(source.getFullYear()).padStart(4, '0')}-${two(source.getMonth() + 1)}-${two(source.getDate())}`
    : `${two(source.getMonth() + 1)}/${two(source.getDate())}/${String(source.getFullYear()).padStart(4, '0')} ${two(source.getHours())}:${two(source.getMinutes())}:${two(source.getSeconds())}`;
}

function invariantDate(value: unknown) {
  const match = /^(\d{4})-(\d\d)-(\d\d)/u.exec(String(value));
  if (!match) throw new RangeError(`Invalid local XML date: ${value}`);
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** A single bounded UTF-8 frame. Dispose closes open elements for repository
 * failures; lexical XML and sink failures leave the writer's committed prefix. */
class XmlWriter {
  sink: LocalXmlSink;
  newLine: string;
  stack: XmlFrame[];
  buffer: Buffer;
  used: number;
  lexicalFailure: boolean;
  sinkFailure: boolean;

  constructor(sink: LocalXmlSink, newLine: string) {
    if (typeof sink?.write !== 'function') throw new TypeError('XML writing requires an asynchronous byte sink.');
    this.sink = sink; this.newLine = newLine; this.stack = [];
    this.buffer = Buffer.alloc(localXmlBufferSize); this.used = 0;
    this.lexicalFailure = false; this.sinkFailure = false;
  }

  async flush() {
    if (!this.used || this.sinkFailure) return;
    const bytes = this.buffer.subarray(0, this.used);
    try { await this.sink.write(bytes); this.used = 0; }
    catch (error) { this.sinkFailure = true; throw error; }
  }

  async bytes(bytes: Uint8Array) {
    for (let offset = 0; offset < bytes.length;) {
      if (this.used === this.buffer.length) await this.flush();
      const count = Math.min(bytes.length - offset, this.buffer.length - this.used);
      this.buffer.set(bytes.subarray(offset, offset + count), this.used);
      this.used += count; offset += count;
    }
  }

  async raw(value: string) {
    for (let offset = 0; offset < value.length;) {
      let end = Math.min(value.length, offset + 2048);
      if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1])) end--;
      await this.bytes(Buffer.from(value.slice(offset, end), 'utf8')); offset = end;
    }
  }

  async begin() {
    await this.bytes(Buffer.from([0xef, 0xbb, 0xbf]));
    await this.raw('<?xml version="1.0" encoding="utf-8" standalone="yes"?>');
    await this.start('Item');
  }

  async start(name: string) {
    if (!isXmlLocalName(name)) {
      this.lexicalFailure = true; throw new XmlError(`Invalid XML element name: ${name}`);
    }
    const parent = this.stack.at(-1);
    if (parent?.pending) { await this.raw('>'); parent.pending = false; }
    if (!parent?.text) await this.raw(this.newLine + '  '.repeat(this.stack.length));
    if (parent) parent.children = true;
    await this.raw('<' + name); this.stack.push({ name, pending: true, children: false, text: false });
  }

  async escaped(value: string) {
    // NewLineHandling.Replace is the native XmlWriter default.
    await this.raw(escapeXml(value).replaceAll('&quot;', '"').replace(/\r\n|\r|\n/gu, this.newLine));
  }

  async text(value: string) {
    const current = this.stack.at(-1);
    if (!current) throw new XmlError('The writer has no open element.');
    if (current.pending) { await this.raw('>'); current.pending = false; }
    current.text = true;
    // WriteStringAsync validates this whole scalar after opening its element,
    // before committing any of its text. Keep validation allocation-free.
    if (/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/u.test(value)) {
      this.lexicalFailure = true;
      throw new XmlError('The value contains an invalid XML character.');
    }
    let start = 0;
    for (let index = 0; index < value.length;) {
      const code = value.codePointAt(index) ?? 0, width = code > 0xffff ? 2 : 1;
      index += width;
      if (index - start >= 2048) {
        // Keep CR/LF together before normalizing this bounded text block.
        if (value[index - 1] === '\r' && value[index] === '\n') index++;
        await this.escaped(value.slice(start, index)); start = index;
      }
    }
    if (start < value.length) await this.escaped(value.slice(start));
  }

  async end() {
    const current = this.stack.at(-1);
    if (!current) throw new XmlError('The writer has no open element.');
    if (current.pending) await this.raw(' />');
    else {
      if (current.children && !current.text) await this.raw(this.newLine + '  '.repeat(this.stack.length - 1));
      await this.raw('</' + current.name + '>');
    }
    this.stack.pop();
  }

  async element(name: string, value: unknown, required = false) {
    if (value == null && !required) return;
    await this.start(name);
    if (value != null && String(value) !== '') await this.text(String(value));
    await this.end();
  }

  async list(plural: string, singular: string, entries: readonly unknown[], project: (value: unknown) => unknown = value => value) {
    if (!entries.length) return;
    await this.start(plural);
    for (const entry of entries) await this.element(singular, project(entry), true);
    await this.end();
  }

  async finish() {
    if (!this.lexicalFailure && !this.sinkFailure) while (this.stack.length) await this.end();
    await this.flush();
  }
}

async function linkedNodes<Item extends LocalXmlWriteItem>(
  item: Item, context: LocalXmlStreamContext<Item>, writer: XmlWriter, type: 'BoxSet' | 'Playlist'
) {
  if (typeof context.prepareLinkedXmlItems !== 'function') {
    throw new TypeError('XML links require one relational path snapshot and bounded pages.');
  }
  // Preparation resolves the complete native batch before opening the plural
  // node. SQL stores IDs, duplicate order and resolved paths, not Node maps.
  const snapshot = await context.prepareLinkedXmlItems(item, { pageSize: localXmlPageSize });
  const errors = [];
  try {
    if (!snapshot || typeof snapshot.pages !== 'function' || typeof snapshot.close !== 'function') {
      throw new TypeError('A linked XML snapshot requires pages() and close().');
    }
    const count = BigInt(snapshot.manualCount);
    if (count < 0n) throw new TypeError('Manual XML link count cannot be negative.');
    if (count) {
      await writer.start(type === 'BoxSet' ? 'CollectionItems' : 'PlaylistItems');
      for await (const page of snapshot.pages({ limit: localXmlPageSize })) {
        if (!Array.isArray(page) || page.length > localXmlPageSize) throw new TypeError('Linked XML pages must contain at most 128 rows.');
        const rows: readonly XmlLinkPath[] = page;
        for (const row of rows) {
          if (typeof row.Path !== 'string' || !clrTrim(row.Path)) continue;
          await writer.start(type === 'BoxSet' ? 'CollectionItem' : 'PlaylistItem');
          await writer.element('Path', row.Path, true); await writer.end();
        }
      }
      await writer.end();
    }
  } catch (error) { errors.push(error); }
  try { if (typeof snapshot?.close === 'function') await snapshot.close(); }
  catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors, 'The linked XML members could not be written.');
}

/** The only serialization API writes to one asynchronous byte sink. It never
 * assembles a complete XML buffer, identifier list or linked-path map. */
export async function streamLocalXml<Item extends LocalXmlWriteItem>(
  item: Item, sink: LocalXmlSink, context: LocalXmlStreamContext<Item> = {}
) {
  const type = localXmlType(item);
  if (type !== 'BoxSet' && type !== 'Playlist') throw new TypeError(`Unsupported local XML saver type: ${type}`);
  const writer = new XmlWriter(sink, context.newLine ?? '\r\n');
  const errors = [];
  try {
    await writer.begin();
    if (item.OfficialRating) await writer.element('ContentRating', item.OfficialRating);
    await writer.element('Added', localDate(item.DateCreated ?? '0001-01-01T00:00:00Z'));
    await writer.element('LockData', item.IsLocked === true ? 'true' : 'false');
    const lockedFields = values(item.LockedFields);
    if (lockedFields.length) await writer.element('LockedFields', lockedFields.join('|'));
    if (item.CriticRating != null) await writer.element('CriticRating', item.CriticRating);
    if (item.Overview) await writer.element('Overview', item.Overview);
    if (item.OriginalTitle) await writer.element('OriginalTitle', item.OriginalTitle);
    if (item.CustomRating) await writer.element('CustomRating', item.CustomRating);
    if (item.Name) await writer.element('LocalTitle', item.Name);
    if (item.ForcedSortName) await writer.element('SortTitle', item.ForcedSortName);
    if (item.PremiereDate != null) await writer.element('PremiereDate', localDate(item.PremiereDate, true));
    if (item.EndDate != null) await writer.element('EndDate', invariantDate(item.EndDate));
    await writer.list('Trailers', 'Trailer', values(item.RemoteTrailers), trailer => failureProperty(trailer, 'Url') ?? failureProperty(trailer, 'url') ?? '');
    await writer.list('Countries', 'Country', values(item.ProductionLocations));
    if (item.DisplayOrder) await writer.element('DisplayOrder', item.DisplayOrder);
    if (item.CommunityRating != null) await writer.element('Rating', item.CommunityRating);
    if (item.ProductionYear != null) await writer.element('ProductionYear', item.ProductionYear);
    if (item.AspectRatio) await writer.element('AspectRatio', item.AspectRatio);
    if (item.PreferredMetadataLanguage) await writer.element('Language', item.PreferredMetadataLanguage);
    if (item.PreferredMetadataCountryCode) await writer.element('CountryCode', item.PreferredMetadataCountryCode);
    if (item.RunTimeTicks != null) await writer.element('RunningTime', BigInt(item.RunTimeTicks) / 600000000n);
    const providerIds: Iterable<[string, unknown]> = item.ProviderIds instanceof Map
      ? item.ProviderIds.entries() : Object.entries(item.ProviderIds ?? {});
    for (const [name, value] of providerIds) {
      if (value) await writer.element(name + 'Id', value);
    }
    if (typeof item.Tagline === 'string' && clrTrim(item.Tagline)) await writer.list('Taglines', 'Tagline', [item.Tagline]);
    await writer.list('Genres', 'Genre', values(item.Genres));
    await writer.list('Studios', 'Studio', values(item.Studios));
    await writer.list('Tags', 'Tag', values(item.Tags));
    const people = typeof context.getPeople === 'function' ? await context.getPeople(item) : context.people ?? [];
    if (people.length) {
      await writer.start('Persons');
      for (const person of people) {
        await writer.start('Person');
        await writer.element('Name', person?.Name, true); await writer.element('Type', person?.Type, true);
        await writer.element('Role', person?.Role, true);
        if (person?.SortOrder != null) await writer.element('SortOrder', person.SortOrder);
        await writer.end();
      }
      await writer.end();
    }
    if (type === 'BoxSet') await linkedNodes(item, context, writer, type);
    if (type === 'Playlist' && context.playlistFile !== true) {
      await writer.element('OwnerUserId', wireGuid(item.OwnerUserId ?? zeroGuid));
      await linkedNodes(item, context, writer, type);
    }
    if (type === 'Playlist') {
      await writer.start('Shares');
      for (const share of values(item.Shares)) {
        await writer.start('Share');
        await writer.element('UserId', nativeGuid(share.UserId).toLowerCase(), true);
        await writer.element('CanEdit', share.CanEdit === true ? 'true' : 'false', true); await writer.end();
      }
      await writer.end();
      const mediaType = typeof item.PlaylistMediaType === 'number' && Number.isInteger(item.PlaylistMediaType)
        ? mediaTypes[item.PlaylistMediaType] ?? String(item.PlaylistMediaType)
        : item.PlaylistMediaType == null ? 'Unknown' : String(item.PlaylistMediaType).split('.').at(-1);
      if (mediaType !== 'Unknown') await writer.element('PlaylistMediaType', mediaType);
    }
  } catch (error) { errors.push(error); }
  try { await writer.finish(); } catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors, 'The local XML document could not be written.');
}
