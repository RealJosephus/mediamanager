import { tokenizeJson } from '@mediamanager/plugin-sdk/core/json-tokens';
import { quoteNativeJsonString } from '@mediamanager/plugin-sdk/core/json';
import type { JsonToken } from '@mediamanager/plugin-sdk/core/json-tokens';

const failure = () => new SyntaxError('The HDHomeRun JSON value cannot be converted to its declared native type.');
const channelFields = ['Name', 'Number', 'Id', 'Path', 'TunerChannelId', 'CallSign', 'TunerHostId', 'ChannelType', 'ChannelGroup', 'ImagePath', 'ImageUrl', 'HasImage', 'IsFavorite', 'IsHD', 'AudioCodec', 'VideoCodec', 'Tags'] as const;

export interface HdHomerunModel {
  FriendlyName: string | null;
  ModelNumber: string | null;
  FirmwareName: string | null;
  FirmwareVersion: string | null;
  DeviceID: string | null;
  DeviceAuth: string | null;
  BaseURL: string | null;
  LineupURL: string | null;
  TunerCount: number;
}

interface HdHomerunLineupEntry {
  GuideNumber: string | null;
  GuideName: string | null;
  VideoCodec: string | null;
  AudioCodec: string | null;
  URL: string | null;
  Favorite: boolean;
  DRM: boolean;
  HD: boolean;
}

type ChannelStringField = Exclude<typeof channelFields[number], 'ChannelType' | 'Tags' | 'HasImage' | 'IsFavorite' | 'IsHD'>;
export type HdHomerunChannel = Record<ChannelStringField, string | null> & {
  ChannelType: 'TV' | 'Radio' | number;
  HasImage: boolean | null;
  IsFavorite: boolean | null;
  IsHD: boolean | null;
  Tags: (string | null)[] | null;
};

export const channelDefaults: Readonly<HdHomerunChannel> = {
  Name: null, Number: null, Id: null, Path: null, TunerChannelId: null, CallSign: null, TunerHostId: null,
  ChannelType: 'TV', ChannelGroup: null, ImagePath: null, ImageUrl: null, HasImage: null, IsFavorite: null, IsHD: null,
  AudioCodec: null, VideoCodec: null, Tags: null,
};

type FieldDecoders<Output> = { readonly [Field in keyof Output]: (token: JsonToken) => Output[Field] };

const scalar = (node: JsonToken) => !node.properties && !node.items;
function string(node: JsonToken, source: string, relaxed: boolean): string | null {
  if (!scalar(node)) throw failure();
  if (node.value == null) return null;
  if (typeof node.value === 'string') { if (!node.value.isWellFormed()) throw failure(); return node.value; }
  if (relaxed) return source.slice(node.start, node.end);
  throw failure();
}
function integer(node: JsonToken, source: string, relaxed: boolean): number {
  if (!scalar(node) || typeof node.value === 'boolean' || node.value === null) throw failure();
  if (typeof node.value === 'string' && !relaxed) throw failure();
  const value = typeof node.value === 'string' ? node.value : source.slice(node.start, node.end);
  if (!/^[+-]?\d+$/u.test(value)) throw failure();
  const result = BigInt(value); if (result < -2147483648n || result > 2147483647n) throw failure(); return Number(result);
}
function boolean(node: JsonToken, source: string, options: { numeric: true }): boolean;
function boolean(node: JsonToken, source: string, options: { nullable: true }): boolean | null;
function boolean(node: JsonToken, source: string, { numeric = false, nullable = false }: { numeric?: boolean; nullable?: boolean } = {}): boolean | null {
  if (scalar(node) && typeof node.value === 'boolean') return node.value;
  if (scalar(node) && nullable && node.value === null) return null;
  if (numeric && typeof node.value !== 'string') return integer(node, source, false) !== 0;
  throw failure();
}
function hasDecoder<Output extends object>(schema: FieldDecoders<Output>, key: string): key is keyof Output & string {
  return Object.hasOwn(schema, key);
}

function object<Output extends object>(node: JsonToken, schema: FieldDecoders<Output>, defaults: Output): Output | null {
  if (scalar(node) && node.value === null) return null;
  if (!node.properties) throw failure();
  const result = structuredClone(defaults);
  const decodeField = <Field extends keyof Output>(key: Field, value: JsonToken): void => { result[key] = schema[key](value); };
  for (const [key, value] of node.properties) if (hasDecoder(schema, key)) decodeField(key, value);
  return result;
}
function parse<Result>(source: string, operation: (node: JsonToken, text: string) => Result): Result {
  source = source.replace(/^\uFEFF/u, '');
  JSON.parse(source); return operation(tokenizeJson(source), source);
}
export function parseModel(source: string): HdHomerunModel | null {
  return parse(source, (node, text) => {
    const readString = (value: JsonToken) => string(value, text, true);
    return object<HdHomerunModel>(node, {
      FriendlyName: readString, ModelNumber: readString, FirmwareName: readString, FirmwareVersion: readString,
      DeviceID: readString, DeviceAuth: readString, BaseURL: readString, LineupURL: readString,
      TunerCount: value => integer(value, text, true),
    }, { FriendlyName: null, ModelNumber: null, FirmwareName: null, FirmwareVersion: null, DeviceID: null, DeviceAuth: null,
      BaseURL: null, LineupURL: null, TunerCount: 0 });
  });
}
export function parseLineup(source: string): (HdHomerunLineupEntry | null)[] {
  return parse(source, (node, text) => {
    if (scalar(node) && node.value === null) return [];
    if (!node.items) throw failure();
    const readString = (value: JsonToken) => string(value, text, true);
    const readBoolean = (value: JsonToken) => boolean(value, text, { numeric: true });
    const schema: FieldDecoders<HdHomerunLineupEntry> = {
      GuideNumber: readString, GuideName: readString, VideoCodec: readString, AudioCodec: readString, URL: readString,
      Favorite: readBoolean, DRM: readBoolean, HD: readBoolean,
    };
    return node.items.map(value => object(value, schema, {
      GuideNumber: null, GuideName: null, VideoCodec: null, AudioCodec: null, URL: null, Favorite: false, DRM: false, HD: false,
    }));
  });
}
const channelTypeNames: Readonly<Record<number, 'TV' | 'Radio' | undefined>> = { 0: 'TV', 1: 'Radio' };
const channelTypeNumbers: Readonly<Record<string, 0 | 1 | undefined>> = { TV: 0, Radio: 1 };

export function parseChannelCache(source: string): (HdHomerunChannel | null)[] {
  return parse(source, (node, text) => {
    if (scalar(node) && node.value === null) throw new TypeError('Value cannot be null. (Parameter collection)');
    if (!node.items) throw failure();
    const readString = (value: JsonToken) => string(value, text, false);
    const readBoolean = (value: JsonToken) => boolean(value, text, { nullable: true });
    const schema: FieldDecoders<HdHomerunChannel> = {
      Name: readString, Number: readString, Id: readString, Path: readString, TunerChannelId: readString,
      CallSign: readString, TunerHostId: readString, ChannelGroup: readString, ImagePath: readString,
      ImageUrl: readString, AudioCodec: readString, VideoCodec: readString,
      HasImage: readBoolean, IsFavorite: readBoolean, IsHD: readBoolean,
      ChannelType: value => {
        const type = integer(value, text, false);
        return channelTypeNames[type] ?? type;
      },
      Tags: value => {
        if (scalar(value) && value.value === null) return null;
        if (!value.items) throw failure(); return value.items.map(value => string(value, text, false));
      } };
    return node.items.map(value => object(value, schema, channelDefaults));
  });
}
export function serializeChannelCache(channels: readonly (HdHomerunChannel | null)[]): string {
  const encodeScalar = (value: unknown) => value == null ? 'null' : typeof value === 'string' ? quoteNativeJsonString(value) : JSON.stringify(value);
  return '[' + channels.map(channel => channel === null ? 'null' : '{' + channelFields.map(key => quoteNativeJsonString(key) + ':'
    + (key === 'ChannelType' ? String(channelTypeNumbers[channel.ChannelType] ?? channel.ChannelType ?? 0)
      : key === 'Tags' && Array.isArray(channel.Tags) ? '[' + channel.Tags.map(encodeScalar).join(',') + ']' : encodeScalar(channel[key]))).join(',') + '}').join(',') + ']';
}
