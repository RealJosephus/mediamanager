import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import { compileNativeIgnoreRegex, foldNativeIgnoreCase } from '../core/native-ignore-regex.js';

interface IgnoreMatchOptions {
  isDirectory?: boolean;
  normalizePath?: boolean;
  signal?: AbortSignal;
}

// Ordered replacers from Ignore 0.2.1. See resources/ignore-license.txt.
const replacements: readonly [RegExp, (match: string, capture: string) => string][] = [
  [new RegExp('\\\\?[' + clrWhitespace + ']+$', 'g'), match => match.startsWith('\\') ? ' ' : ''],
  [new RegExp('\\\\[' + clrWhitespace + ']', 'g'), () => ' '],
  [/\./g, () => '\\.'], [/\+/g, () => '\\+'],
  [/(?!\\)\?/g, () => '[^/]'],
  [/(^[^/]*$)/g, (_, one) => '(^|/)' + one],
  [/(?<!^)(?<!\*)\*(?!\*)/g, () => '[^/]*'],
  [/^(?<!\*)\*(?!\*)/g, () => '.*'],
  [/^(\*\*\/|\*\*)/g, () => '.*'],
  [/(?<=\/)\*\*\//g, () => '(.*/)?'],
  [/^\//g, () => '^'],
  [/\*\*$/g, () => '.*$'],
  [/\*\*/g, () => '[^/]*'],
  [/^([^/^]+\/[^/]+)/g, (_, one) => '^' + one],
  [/^([^/]+)\/$/g, (_, one) => '(/|^)' + one + '/'],
  [/([^/$]+)$/g, (_, one) => one + '(/.*)?$'],
  [/([^/$]+)$/g, (_, one) => one + '$']
];

function parseRule(pattern: string) {
  if (typeof pattern !== 'string') throw new TypeError('An ignore pattern must be a string.');
  if (!clrTrim(pattern) || pattern.startsWith('#')) return { negate: false, expression: null };
  let negate = false;
  if (pattern.startsWith('\\!') || pattern.startsWith('\\#')) pattern = pattern.slice(1);
  else if (pattern.startsWith('!')) { negate = true; pattern = pattern.slice(1); }
  for (const [expression, replace] of replacements) pattern = pattern.replace(expression, replace);
  return { negate, expression: compileNativeIgnoreRegex(pattern) };
}

const MAX_IGNORE_RULES = 4096;
const MAX_IGNORE_PATTERN_LENGTH = 4096;

export class NativeIgnoreRules {
  #rules: ReturnType<typeof parseRule>[] = [];
  constructor(patterns: Iterable<string>) {
    for (const pattern of patterns) {
      if (this.#rules.length >= MAX_IGNORE_RULES) {
        throw new RangeError(`Ignore rule set exceeds maximum of ${MAX_IGNORE_RULES} rules.`);
      }
      if (typeof pattern === 'string' && pattern.length > MAX_IGNORE_PATTERN_LENGTH) {
        throw new RangeError(`Ignore rule pattern exceeds maximum length of ${MAX_IGNORE_PATTERN_LENGTH} characters.`);
      }
      try { this.#rules.push(parseRule(pattern)); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
  }
  get isEmpty() { return this.#rules.length === 0; }
  isIgnored(identityPath: string, { isDirectory = false, normalizePath = process.platform === 'win32', signal }: IgnoreMatchOptions = {}) {
    signal?.throwIfAborted();
    if (this.isEmpty) return true;
    let path = normalizePath ? identityPath.replaceAll('\\', '/') : identityPath;
    if (isDirectory) path = path.replace(/\/+$/, '') + '/';
    path = foldNativeIgnoreCase(path);
    let ignored = false;
    for (const rule of this.#rules) {
      signal?.throwIfAborted();
      if (rule.expression?.test(path, { signal, throwOnLimit: true })) ignored = !rule.negate;
    }
    return ignored;
  }
}
