import { parseLosslessJson, type LosslessJsonPrimitive } from './json.js';

const maxJsonDepth = 128;

export interface JsonSpan { start: number; end: number }
export type JsonProperty = [name: string, token: JsonToken, nameSpan: JsonSpan];
export type JsonToken = JsonSpan & (
  | { value: LosslessJsonPrimitive; properties: undefined; items: undefined }
  | { value: undefined; properties: JsonProperty[]; items: undefined }
  | { value: undefined; properties: undefined; items: JsonToken[] }
);

// Retain every property occurrence and its source span. Consumers validate
// duplicate properties in order even when a later property replaces them.
export function tokenizeJson(text: string, { maxDepth = maxJsonDepth } = {}): JsonToken {
  let cursor = 0;
  const whitespace = () => { while (cursor < text.length && /[ \t\r\n]/u.test(text[cursor])) cursor++; };
  const quoted = (): string => {
    if (text[cursor] !== '"') throw new SyntaxError('Expected JSON string.');
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '"') { cursor++; return JSON.parse(text.slice(start, cursor)); }
      if (text[cursor] === '\\') cursor += 2;
      else cursor++;
    }
    throw new SyntaxError('Unterminated JSON string.');
  };
  function read(depth: number): JsonToken {
    if (depth > maxDepth) throw new SyntaxError(`JSON nesting depth exceeds maximum limit (${maxDepth}).`);
    whitespace();
    if (cursor >= text.length) throw new SyntaxError('Unexpected end of JSON input.');
    const start = cursor;
    if (text[cursor] === '{') {
      const properties: JsonProperty[] = []; cursor++; whitespace();
      if (text[cursor] !== '}') {
        while (true) {
          const keyStart = cursor, key = quoted(); whitespace();
          if (text[cursor] !== ':') throw new SyntaxError("Expected ':' after JSON property name.");
          cursor++;
          const keySpan = { start: keyStart, end: cursor };
          properties.push([key, read(depth + 1), keySpan]); whitespace();
          if (text[cursor] === ',') { cursor++; whitespace(); continue; }
          if (text[cursor] === '}') break;
          throw new SyntaxError("Expected ',' or '}' in JSON object.");
        }
      }
      cursor++;
      return { start, end: cursor, value: undefined, properties, items: undefined };
    }
    if (text[cursor] === '[') {
      const items: JsonToken[] = []; cursor++; whitespace();
      if (text[cursor] !== ']') {
        while (true) {
          items.push(read(depth + 1)); whitespace();
          if (text[cursor] === ',') { cursor++; whitespace(); continue; }
          if (text[cursor] === ']') break;
          throw new SyntaxError("Expected ',' or ']' in JSON array.");
        }
      }
      cursor++;
      return { start, end: cursor, value: undefined, properties: undefined, items };
    }
    if (text[cursor] === '"') {
      const value = quoted();
      return { start, end: cursor, value, properties: undefined, items: undefined };
    }
    while (cursor < text.length && !/[ \t\r\n,}\]]/u.test(text[cursor])) cursor++;
    const value = parseLosslessJson(text.slice(start, cursor));
    if (value !== null && typeof value === 'object') throw new SyntaxError('Expected JSON scalar.');
    return { start, end: cursor, value, properties: undefined, items: undefined };
  }
  const root = read(0);
  whitespace();
  if (cursor !== text.length) throw new SyntaxError('Unexpected trailing characters after JSON value.');
  return root;
}
