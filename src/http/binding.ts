import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { MIMEType } from 'node:util';
import { parseLosslessJson, type LosslessJsonObject, type LosslessJsonValue } from '../core/json.js';
import { wireGuid } from '../users/native.js';
import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import { tokenizeJson, type JsonToken } from '../core/json-tokens.js';

const booleanWhitespace = new RegExp(`^[${clrWhitespace}\\u0000]+|[${clrWhitespace}\\u0000]+$`, 'gu');

export type QueryValues = Iterable<readonly [name: string, value: string]>;
export const jsonSource = Symbol.for('mediamanager.jsonSource');
export interface ParsedRequestBody extends LosslessJsonObject {
  readonly [jsonSource]?: string;
}

export interface RequestBodyStream extends AsyncIterable<Uint8Array> {
  headers: Pick<IncomingHttpHeaders, 'content-type' | 'content-length' | 'transfer-encoding'>;
}

export type BodyBinder<Result> = (body: LosslessJsonValue, source: string, form: boolean) => Result;

interface ReadBodyOptions<Result> {
  allowForm?: boolean;
  allowTextJson?: boolean;
  optional?: boolean;
  bind?: BodyBinder<Result>;
  objectType?: string;
  document?: boolean;
}

export class HttpResult<Body = unknown> {
  declare status: number;
  declare body: Body | undefined;
  declare text: boolean;
  declare headers?: Readonly<Record<string, string>>;

  constructor(status: number, body?: Body, { text = false, headers }: { text?: boolean; headers?: Readonly<Record<string, string>> } = {}) {
    Object.assign(this, { status, body, text });
    if (headers) this.headers = headers;
  }
}
export const noContent = () => new HttpResult<undefined>(204);
export const httpError = (status: number, message?: string) => Object.assign(new Error(message), { status });
export const badRequest = () => new HttpResult(400, {
  type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1', title: 'Bad Request', status: 400,
  traceId: randomUUID(),
});
export const unauthorized = () => new HttpResult(401, {
  type: 'https://tools.ietf.org/html/rfc9110#section-15.5.2', title: 'Unauthorized', status: 401,
  traceId: randomUUID(),
});
const unsupportedMediaType = () => new HttpResult(415, {
  type: 'https://tools.ietf.org/html/rfc9110#section-15.5.16', title: 'Unsupported Media Type', status: 415,
  traceId: randomUUID()
});
export const notFound = () => new HttpResult(404, {
  type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', title: 'Not Found', status: 404,
  traceId: randomUUID(),
});

export class BindingError extends Error {
  declare status: number;
  declare errors: Record<string, string[]>;
  declare path?: string;
  declare line?: number;
  declare position?: number;
  declare modelValidated?: boolean;

  constructor(name: string, message: string) {
    super(message);
    this.status = 400;
    this.errors = { [name]: [message] };
  }
  problem() {
    return { type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1', title: 'One or more validation errors occurred.',
      status: 400, errors: this.errors, traceId: randomUUID() };
  }
}

export function queryValue(query: QueryValues, name: string) {
  return [...query].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

// Only use for explicit selections. Native controllers may accept repeated
// query fields or bind the first occurrence of a scalar.
export function singleQueryValue(query: QueryValues, name: string) {
  const field = name.toLowerCase();
  let result: string | undefined;
  for (const [key, value] of query) {
    if (key.toLowerCase() !== field) continue;
    if (result !== undefined) throw new BindingError(name, 'Only one value may be selected.');
    result = value;
  }
  return result;
}

export function booleanValue(value: string | undefined, name: string): boolean | undefined;
export function booleanValue<Default>(value: string | undefined, name: string, defaultValue: Default): boolean | Default;
export function booleanValue(value: string | undefined, name: string, defaultValue?: unknown): unknown {
  if (value === undefined || value === '') return defaultValue;
  const text = value.replace(booleanWhitespace, '');
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  throw new BindingError(name, `The value '${value}' is not valid.`);
}
export function integerValue(value: string | undefined, name: string): number | undefined;
export function integerValue<Default>(value: string | undefined, name: string, defaultValue: Default): number | Default;
export function integerValue(value: string | undefined, name: string, defaultValue?: unknown): unknown {
  if (value === undefined || value === '') return defaultValue;
  if (/^[+-]?\d+$/.test(value.trim()) && Number(value) >= -2147483648 && Number(value) <= 2147483647) return Number(value);
  throw new BindingError(name, `The value '${value}' is not valid.`);
}
export function guidValue(value: unknown, name: string): string | undefined;
export function guidValue<Default>(value: unknown, name: string, defaultValue: Default): string | Default;
export function guidValue(value: unknown, name: string, defaultValue?: unknown): unknown {
  if (value === undefined || value === '') return defaultValue;
  try { return wireGuid(value); }
  catch { throw new BindingError(name, `The value '${value}' is not valid.`); }
}

// The native binder splits a single value and trims repeated values individually.
function delimitedStringValues(query: QueryValues, name: string, separator: ',' | '|'): string[] {
  const values = [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
  const entries = values.length > 1 ? values : values[0]?.split(separator).filter(value => value !== '') ?? [];
  return entries.map(clrTrim);
}

export function commaStringValues(query: QueryValues, name: string) {
  return delimitedStringValues(query, name, ',');
}

export function pipeStringValues(query: QueryValues, name: string) {
  return delimitedStringValues(query, name, '|');
}

export function commaGuidValues(query: QueryValues, name: string) {
  const result: string[] = [];
  for (const entry of commaStringValues(query, name)) {
    try { result.push(wireGuid(entry)); }
    catch { /* Actual native binder logs and discards malformed GUID values. */ }
  }
  return result;
}

// Int32Converter wraps a malformed value in ArgumentException. Unlike a bad
// Guid, it stops collection binding before the action can process any years.
export function commaInt32Values(query: QueryValues, name: string) {
  return commaStringValues(query, name).map(value => {
    const hex = /^(?:0x|#|&h)([0-9a-f]+)$/iu.exec(value);
    const number = hex ? BigInt('0x' + hex[1]) : /^[+-]?\d+$/u.test(value) ? BigInt(value) : null;
    if (number === null || (hex ? number > 0xffffffffn : number < -2147483648n || number > 2147483647n)) {
      throw httpError(400, 'Error processing request.');
    }
    return Number(BigInt.asIntN(32, number));
  });
}

export function member<Value>(object: Readonly<Record<string, Value>>, name: string): Value | undefined;
export function member(object: object, name: string): unknown;
export function member(object: object, name: string): unknown {
  const key = Object.keys(object).find(key => key.toLowerCase() === name.toLowerCase());
  const properties: Readonly<Record<string, unknown>> = Object(object);
  return key === undefined ? undefined : properties[key];
}
export function requireMember<Value>(object: Readonly<Record<string, Value>>, name: string): NonNullable<Value>;
export function requireMember(object: object, name: string): unknown;
export function requireMember(object: object, name: string): unknown {
  const value = member(object, name);
  if (value === null || value === undefined || typeof value === 'string' && !value.trim()) throw new BindingError(name, `The ${name} field is required.`);
  return value;
}

function unclosedJsonContainer(text: string): string | false {
  const closings = [];
  let quoted = false, escaped = false;
  for (const character of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{' || character === '[') closings.push(character === '{' ? '}' : ']');
    else if (character === '}' || character === ']') { if (closings.pop() !== character) return false; }
  }
  if (quoted || !closings.length) return false;
  // Completing only a missing value and the open containers distinguishes an
  // otherwise valid JSON prefix from malformed tokens earlier in the body.
  const completion = text + (text.trimEnd().endsWith(':') ? 'null' : '') + closings.reverse().join('');
  try {
    JSON.parse(completion);
    let pendingPath = '$';
    if (text.trimEnd().endsWith(':')) {
      function visit(node: JsonToken, path: string) {
        if (node.start === text.length) pendingPath = path;
        for (const [name, value] of node.properties ?? []) visit(value, `${path}.${name}`);
        for (const [index, value] of (node.items ?? []).entries()) visit(value, `${path}[${index}]`);
      }
      visit(tokenizeJson(completion), '$');
    }
    return pendingPath;
  }
  catch { return false; }
}

export function readBody(request: RequestBodyStream, options?: ReadBodyOptions<never> & { bind?: undefined }): Promise<ParsedRequestBody>;
export function readBody<Result>(request: RequestBodyStream, options: ReadBodyOptions<Result> & {
  bind: BodyBinder<Result>; optional?: false;
}): Promise<Awaited<Result>>;
export function readBody<Result>(request: RequestBodyStream, options: ReadBodyOptions<Result>): Promise<ParsedRequestBody | Awaited<Result>>;
export async function readBody(request: RequestBodyStream,
  { allowForm = false, allowTextJson = false, optional = false, bind, objectType, document = false }: ReadBodyOptions<unknown> = {}): Promise<unknown> {
  if (optional && !request.headers['transfer-encoding'] && !(Number(request.headers['content-length']) > 0)) return {};
  let media: MIMEType;
  try { media = new MIMEType(request.headers['content-type'] ?? ''); } catch { throw unsupportedMediaType(); }
  const type = media.essence, json = type === 'application/json' || type.endsWith('+json');
  if (!json && !(allowForm && type === 'application/x-www-form-urlencoded')
    && !(allowTextJson && type === 'text/plain')) throw unsupportedMediaType();
  let decoder: InstanceType<typeof TextDecoder> | undefined;
  if (json) {
    try { decoder = new TextDecoder(media.params.get('charset') ?? 'utf-8', { fatal: true }); }
    catch { throw unsupportedMediaType(); }
    if (!['utf-8', 'utf-16le'].includes(decoder.encoding)) throw unsupportedMediaType();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 30_000_000) throw httpError(413, 'Request body too large.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let text: string;
  try { text = decoder ? decoder.decode(bytes) : bytes.toString('utf8'); }
  catch { throw new BindingError('$', 'The request body is not valid JSON.'); }
  if (!text.length) { if (optional) return {}; throw new BindingError('', 'A non-empty request body is required.'); }
  const arrayStart = /^[ \t\r\n]*\[/.exec(text);
  if (objectType && arrayStart) {
    const consumed = arrayStart[0], line = consumed.split('\n').length - 1, position = Buffer.byteLength(consumed.slice(consumed.lastIndexOf('\n') + 1));
    throw new BindingError('$', `The JSON value could not be converted to ${objectType}. Path: $ | LineNumber: ${line} | BytePositionInLine: ${position}.`);
  }
  let body: LosslessJsonValue;
  if (allowForm && type === 'application/x-www-form-urlencoded') body = Object.fromEntries(new URLSearchParams(text));
  else {
    try { body = parseLosslessJson(text); }
    catch {
      const incomplete = unclosedJsonContainer(text);
      const incompletePath = incomplete && document ? '$' : incomplete;
      if (incompletePath) {
        const line = text.split('\n').length - 1, position = Buffer.byteLength(text.slice(text.lastIndexOf('\n') + 1));
        throw new BindingError(incompletePath, `Expected depth to be zero at the end of the JSON payload. There is an open JSON object or array that should be closed. Path: ${incompletePath} | LineNumber: ${line} | BytePositionInLine: ${position}.`);
      }
      throw new BindingError('$', 'The request body is not valid JSON.');
    }
  }
  // Model binders parse the supplied source to retain JSON tokens and offsets.
  // A decoded form has no JSON source, so give them the decoded fields as JSON.
  if (bind) {
    const form = type === 'application/x-www-form-urlencoded';
    return bind(body, form ? JSON.stringify(body) : text, form);
  }
  if (optional && body === null) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BindingError('', 'A non-empty request body is required.');
  if (type !== 'application/x-www-form-urlencoded') Object.defineProperty(body, jsonSource, { value: text });
  return body;
}
