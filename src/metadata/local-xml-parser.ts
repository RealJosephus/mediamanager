import { newNativeItemEntity, releaseNativeItemLinks } from '../library/native-item-entity.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import { nativeGuid } from '../users/native.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { parseInvariantDateExact } from '../core/invariant-date-format.js';
import { readLocalXmlStepsStreaming } from './local-xml-stream.js';
import { tryParseClrInt32Enum } from './clr-enum.js';
import { trySetProviderId } from './provider-ids.js';
import { clrTrim } from './whitespace.js';
import { addPerson } from './people.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { NativeLinkSession } from '../library/native-item-entity-contracts.js';
import type { MetadataPerson } from './contracts.js';
import type { StreamXmlNode } from './local-xml-stream.js';

export const localXmlTypes = ['BoxSet', 'Playlist'] as const;
export type LocalXmlType = typeof localXmlTypes[number];
export const localXmlNativeTypes: Readonly<Record<LocalXmlType, string>> = {
  BoxSet: 'MediaBrowser.Controller.Entities.Movies.BoxSet',
  Playlist: 'MediaBrowser.Controller.Playlists.Playlist'
};
export type LocalXmlExternalId = string | { Key?: string | null };
export interface LocalXmlMetadataResult {
  Item: NativeItemEntity;
  HasMetadata: boolean;
  People?: MetadataPerson[] | null;
}
type Awaitable<Value> = Value | PromiseLike<Value>;
interface LocalXmlLink { Type: 'Manual'; ItemId: null; Path: string | null; LibraryItemId: string | null }
interface LocalXmlShare { UserId: string; CanEdit: boolean }
interface LocalXmlMemberWriter {
  append(link: LocalXmlLink): unknown;
  finish(): unknown;
  abort(): unknown;
}
export interface LocalXmlMemberStore {
  createWriter(options: { session: NativeLinkSession; parentId: string }): Awaitable<LocalXmlMemberWriter>;
  release(links: unknown, options?: { session?: NativeLinkSession }): unknown;
  flushReleases(options?: { session?: NativeLinkSession }): unknown;
  withSession<Result>(operation: (session: NativeLinkSession) => Awaitable<Result>): Awaitable<Result>;
}
interface LocalXmlParseOptions {
  type?: LocalXmlType;
  externalIdInfos?: readonly LocalXmlExternalId[];
  signal?: AbortSignal;
  result?: LocalXmlMetadataResult | null;
  linkedChildren?: LocalXmlMemberStore;
  session?: NativeLinkSession;
}
type LocalXmlInput = Parameters<typeof readLocalXmlStepsStreaming>[0];

const mediaTypes = ['Unknown', 'Video', 'Audio', 'Photo', 'Book'];
const metadataFields = ['Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating'];
const personKinds = ['Unknown', 'Actor', 'Director', 'Composer', 'Writer', 'GuestStar', 'Producer', 'Conductor', 'Lyricist',
  'Arranger', 'Engineer', 'Mixer', 'Remixer', 'Creator', 'Artist', 'AlbumArtist', 'Author', 'Illustrator', 'Penciller',
  'Inker', 'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator', 'Narrator'];
const strings: Readonly<Record<string, string>> = { OriginalTitle: 'OriginalTitle', LocalTitle: 'Name', SortTitle: 'ForcedSortName', Overview: 'Overview',
  Description: 'Overview', Language: 'PreferredMetadataLanguage', CountryCode: 'PreferredMetadataCountryCode',
  ContentRating: 'OfficialRating', MPAARating: 'OfficialRating', CustomRating: 'CustomRating' };
const scalarNames = new Set([...Object.keys(strings), 'Added', 'CriticRating', 'LockedFields', 'PlaceOfBirth', 'RunningTime',
  'AspectRatio', 'LockData', 'Network', 'Director', 'Writer', 'Actors', 'GuestStars', 'Trailer', 'DisplayOrder', 'ProductionYear',
  'Rating', 'IMDBrating', 'BirthDate', 'PremiereDate', 'FirstAired', 'DeathDate', 'EndDate', 'CollectionNumber', 'OwnerUserId', 'Format3D']);
const zeroGuid = '00000000-0000-0000-0000-000000000000';
const numericText = (raw: string) => clrTrim(raw).replace(/\0+$/u, '');
const int32 = (raw: string) => { const value = numericText(raw); return /^[+-]?\d+$/u.test(value) && Number(value) >= -2147483648 && Number(value) <= 2147483647 ? Number(value) : null; };

function single(raw: string, { decimalOnly = false } = {}) {
  const value = numericText(raw), special = /^([+-]?)(NaN|Infinity)$/iu.exec(value);
  if (special) return special[2].toLowerCase() === 'nan' ? NaN : special[1] === '-' ? -Infinity : Infinity;
  const expression = decimalOnly ? /^(?:\d+(?:\.\d*)?|\.\d+)$/u : /^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
  return expression.test(value) ? Math.fround(Number(value.replaceAll(',', ''))) : null;
}

function stringArray(raw: string) {
  const value = clrTrim(raw), separator = value.includes(',') && !value.includes('|') ? ',' : '|';
  return value.split(separator).filter(entry => clrTrim(entry)).map(clrTrim);
}

function append(item: NativeItemEntity, field: 'Genres' | 'Studios', value: string) {
  if (value && !item[field].some(entry => ordinalIgnoreCaseEquals(entry, value))) item[field] = [...item[field], value];
}
function trailer(item: NativeItemEntity, value: string) {
  if (!value) return;
  const stored = item.RemoteTrailers;
  if (!Array.isArray(stored)) throw new TypeError('Native XML trailers require the item trailer collection.');
  const trailers: readonly unknown[] = stored;
  if (!trailers.some(entry => ordinalIgnoreCaseEquals(failureProperty(entry, 'Url'), value))) {
    item.RemoteTrailers = [...trailers, { Url: value }];
  }
}
function personFromNode(node: StreamXmlNode) {
  const person: MetadataPerson = { Name: '', Role: '', Type: 'Actor', SortOrder: null, ImageUrl: null, ProviderIds: {} };
  for (const child of node.children) {
    const value = clrTrim(child.text);
    if (['name', 'Name'].includes(child.name)) person.Name = value;
    else if (['role', 'Role'].includes(child.name)) person.Role = value;
    else if (['type', 'Type'].includes(child.name)) person.Type = tryParseClrInt32Enum(value, personKinds, { ignoreCase: true }) ?? 'Unknown';
    else if (['order', 'sortorder', 'SortOrder'].includes(child.name)) { const order = int32(value); if (order != null) person.SortOrder = order; }
    else if (child.name === 'thumb') person.ImageUrl = value;
  }
  return person.Name ? person : null;
}
function linkedChild(node: StreamXmlNode) {
  const child: LocalXmlLink = { Type: 'Manual', ItemId: null, Path: null, LibraryItemId: null };
  for (const field of node.children) {
    if (field.name === 'Path') child.Path = clrTrim(field.text);
    else if (field.name === 'ItemId') child.LibraryItemId = clrTrim(field.text);
  }
  return child.Path || child.LibraryItemId ? child : null;
}
function shareFromNode(node: StreamXmlNode): LocalXmlShare | null {
  let userId: string | null = null, canEdit = false;
  for (const field of node.children) {
    if (field.name === 'UserId') userId = clrTrim(field.text);
    else if (field.name === 'CanEdit') canEdit = ordinalIgnoreCaseEquals(clrTrim(field.text), 'true');
  }
  try { return userId ? { UserId: nativeGuid(userId).toLowerCase(), CanEdit: canEdit } : null; } catch { return null; }
}

/** Parse the native local XML contract into a fresh typed entity. Supplying a
 * result retains observable partial assignments when XmlReader throws. */
export async function parseLocalXml(xml: LocalXmlInput, {
  type, externalIdInfos = [], signal, result, linkedChildren, session
}: LocalXmlParseOptions = {}) {
  if (!type || !localXmlNativeTypes[type]) throw new TypeError(`Unsupported local XML parser type: ${type}`);
  const suppliedResult = result != null;
  result ??= { Item: newNativeItemEntity(localXmlNativeTypes[type]), HasMetadata: false };
  const people: MetadataPerson[] = [];
  result.People = people;
  const item = result.Item, providerIds = new Map<string, string | null | undefined>();
  for (const info of externalIdInfos) {
    const key = typeof info === 'string' ? info : info.Key;
    const nodeName = ordinalIgnoreCaseKey(key + 'Id');
    if (!providerIds.has(nodeName)) providerIds.set(nodeName, key);
  }
  providerIds.set(ordinalIgnoreCaseKey('IMDB'), 'Imdb');
  let tags: string[] = [], shares: LocalXmlShare[] = [];
  const memberWriters = new Map<string, LocalXmlMemberWriter>(), errors: unknown[] = [];
  if (!linkedChildren || !session) throw new TypeError('Native XML members require their runtime SQL importer session.');
  // Provider names are ordinal-ignore-case, but all built-in XML nodes are exact.
  const names = (name: string) => scalarNames.has(name) || type === 'Playlist' && name === 'PlaylistMediaType'
    || providerIds.has(ordinalIgnoreCaseKey(name));
  try { for await (const step of readLocalXmlStepsStreaming(xml, { scalarNames: names, type })) {
    if (step.type === 'traversal') { signal?.throwIfAborted(); continue; }
    if (step.type === 'container-start') {
      if (['CollectionItems','PlaylistItems'].includes(step.name)) memberWriters.set(step.name,
        await linkedChildren.createWriter({ session, parentId: item.Id }));
      else if (step.name === 'Tags') tags = [];
      else if (step.name === 'Shares') shares = [];
      continue;
    }
    if (step.type === 'container-end') {
      if (step.name === 'Tags') { item.Tags = [...new Set(tags)]; tags = []; }
      else if (step.name === 'Shares') { item.Shares = shares; shares = []; }
      else if (['CollectionItems', 'PlaylistItems'].includes(step.name)) {
        const writer = memberWriters.get(step.name);
        if (!writer) throw new TypeError('The local XML member container requires its writer.');
        if (!suppliedResult) {
          // The prior container has no external owner and is about to be
          // replaced. Release it before finish can retire a failed session.
          releaseNativeItemLinks(item);
          await linkedChildren.flushReleases({ session });
        }
        // finish owns both publication and cleanup once it starts.
        memberWriters.delete(step.name);
        const links = await writer.finish();
        try { item.LinkedChildren = links; }
        catch (error) {
          const assignmentErrors = [error];
          if (item.LinkedChildren !== links) try { await linkedChildren.release(links, { session }); }
          catch (cleanup) { assignmentErrors.push(cleanup); }
          throw operationFailure(assignmentErrors, 'Native XML member assignment failed.');
        }
        await linkedChildren.flushReleases({ session });
      }
      continue;
    }
    if (step.type === 'container-node') {
      const { node, container } = step, value = clrTrim(node.text);
      if (container === 'TagLines' && value) item.Tagline = value;
      else if (container === 'Genres') append(item, 'Genres', value);
      else if (container === 'Studios') append(item, 'Studios', value);
      else if (container === 'Trailers') trailer(item, value);
      else if (container === 'Persons') { const person = personFromNode(node); if (person) addPerson(people, person); }
      else if (container === 'Tags' && value) tags.push(value);
      else if (container === 'Shares') { const share = shareFromNode(node); if (share) shares.push(share); }
      else if (['CollectionItems', 'PlaylistItems'].includes(container)) {
        const child = linkedChild(node);
        if (!child) continue;
        const writer = memberWriters.get(container);
        if (!writer) throw new TypeError('The local XML member container requires its writer.');
        await writer.append(child);
      }
      continue;
    }
    const { node } = step, value = clrTrim(node.text);
    if (Object.hasOwn(strings, node.name)) item[strings[node.name]] = value;
    else if (node.name === 'Added') { const date = parseInvariantDate(node.text, { offsetMinutes: () => 0 }); if (date != null) item.DateCreated = date; }
    else if (node.name === 'CriticRating') { const rating = single(node.text); if (rating != null) item.CriticRating = Number.isFinite(rating) ? rating : null; }
    else if (node.name === 'LockedFields' && value) item.LockedFields = node.text.split('|').map(value =>
      tryParseClrInt32Enum(value, metadataFields, { ignoreCase: true })).filter(value => value != null);
    else if (node.name === 'RunningTime' && value) { const minutes = int32(value.split(' ')[0]); if (minutes != null) item.RunTimeTicks = BigInt(minutes) * 600000000n; }
    else if (node.name === 'LockData') item.IsLocked = ordinalIgnoreCaseEquals(value, 'true');
    else if (node.name === 'Network') for (const studio of stringArray(node.text)) append(item, 'Studios', studio);
    else if (['Director', 'Writer', 'Actors', 'GuestStars'].includes(node.name)) for (const name of stringArray(node.text)) {
      addPerson(people, { Name: name, Type: node.name === 'Actors' ? 'Actor' : node.name === 'GuestStars' ? 'GuestStar' : node.name,
        Role: null, SortOrder: null, ImageUrl: null, ProviderIds: {} });
    }
    else if (node.name === 'Trailer') trailer(item, value);
    else if (node.name === 'DisplayOrder' && type === 'BoxSet' && value) item.DisplayOrder = value;
    else if (node.name === 'ProductionYear') { const year = int32(node.text); if (year != null && year > 1850) item.ProductionYear = year; }
    else if (['Rating', 'IMDBrating'].includes(node.name) && value) { const rating = single(value.replaceAll(',', '.'), { decimalOnly: true }); if (rating != null) item.CommunityRating = Number.isFinite(rating) ? rating : null; }
    else if (['BirthDate', 'PremiereDate', 'FirstAired', 'DeathDate', 'EndDate'].includes(node.name)) {
      const date = parseInvariantDateExact(node.text, 'yyyy-MM-dd');
      if (date != null) {
        if (['DeathDate', 'EndDate'].includes(node.name)) item.EndDate = date;
        else { item.PremiereDate = date; item.ProductionYear = Number(date.slice(0, 4)); }
      }
    }
    else if (node.name === 'CollectionNumber') trySetProviderId(item, 'TmdbCollection', value);
    else if (node.name === 'OwnerUserId' && type === 'Playlist') { try { const id = nativeGuid(value).toLowerCase(); if (id !== zeroGuid) item.OwnerUserId = id; } catch {} }
    else if (node.name === 'PlaylistMediaType' && type === 'Playlist') { const mediaType = tryParseClrInt32Enum(value, mediaTypes); if (mediaType != null) item.PlaylistMediaType = mediaType; }
    else if (providerIds.has(ordinalIgnoreCaseKey(node.name))) trySetProviderId(item, providerIds.get(ordinalIgnoreCaseKey(node.name)), value);
  }
  } catch (error) { errors.push(error); }
  if (errors.length && !suppliedResult) {
    // An abort may retire this session after a failed DROP. Relinquish any
    // earlier internal result while its publishing connection is still usable.
    try { releaseNativeItemLinks(item); } catch (error) { errors.push(error); }
    try { await linkedChildren.flushReleases({ session }); } catch (error) { errors.push(error); }
  }
  for (const writer of memberWriters.values()) try { await writer.abort(); }
  catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors, 'Native XML member import failed.');
  result.HasMetadata = true;
  return result;
}

export async function fetchLocalXml(read: () => Awaitable<LocalXmlInput>, options: LocalXmlParseOptions) {
  if (options.result != null) options.result.People = [];
  return parseLocalXml(await read(), options);
}
