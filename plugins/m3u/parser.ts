import path from 'node:path';
import { md5Guid, lowerInvariant } from '@mediamanager/plugin-sdk/core/identity';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import type { StorageBytes } from '@mediamanager/plugin-sdk/storage/contracts';

// Behavioral port of the designated Jellyfin M3uParser.cs (GPL-2.0-only).

const blank = (value: string | null | undefined) => value == null || clrTrim(value) === '';
const floating = (value: unknown): value is string => typeof value === 'string' && /^(?:[+-]?(?:NaN|Infinity)|[+-]?(?:(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?))[\0]*$/iu
  .test(value.replace(/^[\t-\r ]+|[\t-\r ]+$/gu, ''));
const validNumber = (value: string | null | undefined) => !blank(value) && value !== '-1' && value !== '0' && floating(value);
const parts = (value: string) => value.split(',').filter(value => value !== '');
const stripNumber = (value: string) => value.replace(/^[ .]+|[ .]+$/gu, '');

function attributes(text: string) {
  const values = new Map<string, string>();
  let remaining = text;
  let lowerRemaining = lowerInvariant(text);
  const removed = new Set<string>();
  for (const match of text.matchAll(/([a-z0-9\-_]+)="([^"]+)"/giu)) {
    const [, key, value] = match;
    values.set(lowerInvariant(key), value);
    const remove = lowerInvariant(key + '="' + value + '"');
    if (!remove || removed.has(remove)) continue;
    removed.add(remove);
    if (lowerRemaining.length !== remaining.length) {
      let offset;
      while ((offset = lowerInvariant(remaining).indexOf(remove)) !== -1) {
        remaining = remaining.slice(0, offset) + remaining.slice(offset + remove.length);
      }
      lowerRemaining = lowerInvariant(remaining);
      continue;
    }
    let pos = lowerRemaining.indexOf(remove);
    if (pos === -1) continue;
    const chunks = [], lowerChunks = [];
    let cursor = 0;
    while (pos !== -1) {
      chunks.push(remaining.slice(cursor, pos));
      lowerChunks.push(lowerRemaining.slice(cursor, pos));
      cursor = pos + remove.length;
      pos = lowerRemaining.indexOf(remove, cursor);
    }
    chunks.push(remaining.slice(cursor));
    lowerChunks.push(lowerRemaining.slice(cursor));
    remaining = chunks.join('');
    lowerRemaining = lowerChunks.join('');
  }
  return { values, remaining };
}

function nameAndNumber(text: string, values: ReadonlyMap<string, string>, url: string) {
  const entries = parts(text), title = entries.length > 1 ? clrTrim(entries[entries.length - 1]) : null;
  let name: string | null | undefined = title;
  if (name != null && !blank(name)) {
    const split = name.indexOf(' ');
    if (split > 0 && floating(stripNumber(name.slice(0, split)))) name = name.slice(split + 1).replace(/^[ -]+|[ -]+$/gu, '');
  }
  if (blank(name)) name = values.get('tvg-name');
  if (blank(name)) name = values.get('tvg-id');
  if (blank(name)) name = null;
  const preferredNumber = values.get('tvg-chno');
  let number = floating(preferredNumber) ? preferredNumber : null;
  if (!validNumber(number)) {
    if (values.has('tvg-id')) {
      const tunerId = values.get('tvg-id'), channelId = values.get('channel-id');
      if (floating(tunerId)) number = tunerId;
      else if (floating(channelId)) number = channelId;
    }
    if (blank(number) && title != null && !blank(title)) {
      const split = title.indexOf(' ');
      if (split > 0 && floating(stripNumber(title.slice(0, split)))) number = stripNumber(title.slice(0, split));
    }
  }
  if (!validNumber(number)) number = null;
  if (number != null && !blank(number)) number = clrTrim(number);
  else {
    const tail = url.slice(url.lastIndexOf('/') + 1);
    // Native uses the literal URL tail, including its query, as a file name.
    number = path.parse(tail).name;
    if (!validNumber(number)) number = null;
  }
  return { Name: name ?? null, Number: number };
}

export function parseM3uText(text: string, { channelIdPrefix, tunerHostId }: { channelIdPrefix: string; tunerHostId: string | null }) {
  const channels = []; let extInf = '';
  for (const raw of text.split(/\r\n|\r|\n/u)) {
    const line = clrTrim(raw);
    if (blank(line) || /^#EXTM3U/iu.test(line)) continue;
    if (/^#EXTINF:/iu.test(line)) { extInf = clrTrim(line.slice(8)); continue; }
    if (blank(extInf) || line.startsWith('#')) continue;
    let valid = false;
    try { valid = ['http:', 'https:', 'rtsp:', 'rtp:', 'udp:'].includes(new URL(line).protocol.toLowerCase()); } catch { /* Invalid channel URLs consume the pending EXTINF. */ }
    if (valid) {
      const { values, remaining } = attributes(clrTrim(extInf));
      const tvg = values.get('tvg-id'), channelId = values.get('channel-id');
      channels.push({ ...nameAndNumber(remaining, values, line), Id: channelIdPrefix + md5Guid(line), Path: line,
        TunerChannelId: tvg == null || blank(tvg) ? channelId ?? null : tvg, CallSign: null, TunerHostId: tunerHostId,
        ChannelType: 'TV' as const, ChannelGroup: values.get('group-title') ?? null, ImagePath: null,
        ImageUrl: values.get('tvg-logo') ?? values.get('logo') ?? null, HasImage: null, IsFavorite: null,
        IsHD: null, AudioCodec: null, VideoCodec: null, Tags: null });
    }
    extInf = '';
  }
  return channels;
}

export type M3uChannel = ReturnType<typeof parseM3uText>[number];

export function isEmptyM3u(text: string): boolean {
  const [header, ...lines] = text.split(/\r\n|\r|\n/u).map(clrTrim).filter(line => line !== '');
  return /^#EXTM3U(?:\s|$)/iu.test(header ?? '') &&
    lines.every(line => line.startsWith('#') && !/^#EXTINF:/iu.test(line));
}

export async function decodeM3u(bytes: StorageBytes, { signal, maxBytes = 64 * 1024 * 1024 }: { signal?: AbortSignal; maxBytes?: number } = {}): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of bytes) {
    signal?.throwIfAborted();
    const buffer = Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      throw Object.assign(new Error(`The M3U playlist exceeded the maximum allowed size of ${maxBytes} bytes.`), { code: 'size-limit-exceeded' });
    }
    chunks.push(buffer);
  }
  const data = Buffer.concat(chunks); let encoding = 'utf-8', offset = 0;
  if (data.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0, 0]))) { encoding = 'utf-32le'; offset = 4; }
  else if (data.subarray(0, 4).equals(Buffer.from([0, 0, 0xfe, 0xff]))) { encoding = 'utf-32be'; offset = 4; }
  else if (data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) offset = 3;
  else if (data.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) { encoding = 'utf-16le'; offset = 2; }
  else if (data.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) { encoding = 'utf-16be'; offset = 2; }
  if (!encoding.startsWith('utf-32')) return new TextDecoder(encoding, { ignoreBOM: true }).decode(data.subarray(offset));
  const output = []; for (; offset + 4 <= data.length; offset += 4) {
    const point = encoding === 'utf-32le' ? data.readUInt32LE(offset) : data.readUInt32BE(offset);
    output.push(point > 0x10ffff || point >= 0xd800 && point <= 0xdfff ? '\ufffd' : String.fromCodePoint(point));
  }
  if (offset < data.length) output.push('\ufffd');
  return output.join('');
}
