import { parseLosslessJson } from './json.js';

const maxJsonDepth = 128;

// Retain every property occurrence and its source span. Consumers validate
// duplicate properties in order even when a later property replaces them.
export function tokenizeJson(text, { maxDepth = maxJsonDepth } = {}) {
  let cursor = 0;
  const whitespace = () => { while (cursor < text.length && /[ \t\r\n]/u.test(text[cursor])) cursor++; };
  const quoted = () => {
    if (text[cursor] !== '"') throw new SyntaxError('Expected JSON string.');
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '"') { cursor++; return JSON.parse(text.slice(start, cursor)); }
      if (text[cursor] === '\\') cursor += 2;
      else cursor++;
    }
    throw new SyntaxError('Unterminated JSON string.');
  };
  function read(depth) {
    if (depth > maxDepth) throw new SyntaxError(`JSON nesting depth exceeds maximum limit (${maxDepth}).`);
    whitespace();
    if (cursor >= text.length) throw new SyntaxError('Unexpected end of JSON input.');
    const start = cursor;
    let value, properties, items;
    if (text[cursor] === '{') {
      properties = []; cursor++; whitespace();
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
    } else if (text[cursor] === '[') {
      items = []; cursor++; whitespace();
      if (text[cursor] !== ']') {
        while (true) {
          items.push(read(depth + 1)); whitespace();
          if (text[cursor] === ',') { cursor++; whitespace(); continue; }
          if (text[cursor] === ']') break;
          throw new SyntaxError("Expected ',' or ']' in JSON array.");
        }
      }
      cursor++;
    } else if (text[cursor] === '"') value = quoted();
    else {
      while (cursor < text.length && !/[ \t\r\n,}\]]/u.test(text[cursor])) cursor++;
      value = parseLosslessJson(text.slice(start, cursor));
    }
    return { start, end: cursor, value, properties, items };
  }
  const root = read(0);
  whitespace();
  if (cursor !== text.length) throw new SyntaxError('Unexpected trailing characters after JSON value.');
  return root;
}
