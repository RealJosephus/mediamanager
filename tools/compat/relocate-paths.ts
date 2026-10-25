import path from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import type {} from '../../src/core/json.ts';

function stripTrailingSeparators(value: string) {
  if (/^[A-Za-z]:[\\/]+$/u.test(value)) return value.slice(0, 3);
  if (/^\/+$/u.test(value)) return '/';
  return value.replace(/[\\/]+$/u, '');
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapeXml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function uniqueSourceForms(fromRoot: string) {
  const resolved = stripTrailingSeparators(path.resolve(fromRoot));
  const posix = stripTrailingSeparators(resolved.replaceAll('\\', '/'));
  const forms = new Set([resolved, posix]);
  if (typeof fromRoot === 'string' && fromRoot) {
    const raw = stripTrailingSeparators(fromRoot);
    if (raw) {
      forms.add(raw);
      forms.add(stripTrailingSeparators(raw.replaceAll('\\', '/')));
    }
  }
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

function pathPrefixPattern(forms: string[]) {
  const leftBoundary = /(?:^|(?<=[\s"'<>=(,;\[]|\b[Ff][Ii][Ll][Ee]:\/\/\/?))/u;
  return new RegExp(`${leftBoundary.source}(?:${forms.map(escapeRegExp).join('|')})(?=$|[\\\\/"'<>\\s])`,
    process.platform === 'win32' ? 'giu' : 'gu');
}

/**
 * Relocates a filesystem prefix inside a plain (unescaped) string in a single
 * left-to-right pass with path-segment boundary checking so replacement targets
 * that contain the source prefix are never rewritten twice and sibling paths
 * sharing the same string prefix are untouched.
 */
export function relocatePathString(text: string, fromRoot: string, toRoot: string) {
  if (typeof text !== 'string' || !text) return text;
  const forms = uniqueSourceForms(fromRoot);
  if (!forms.length) return text;
  const targetNative = stripTrailingSeparators(path.resolve(toRoot));
  const targetPosix = stripTrailingSeparators(targetNative.replaceAll('\\', '/'));
  return text.replace(pathPrefixPattern(forms), match => {
    const usesBackslash = match.includes('\\') && !match.includes('/');
    const usesForwardSlash = match.includes('/') && !match.includes('\\');
    if (usesForwardSlash) return targetPosix;
    if (usesBackslash) return targetNative;
    return targetNative;
  });
}

function relocateJson(content: string, fromRoot: string, toRoot: string, space?: number) {
  let changed = false;
  const relocate = (original: string) => {
    const updated = relocatePathString(original, fromRoot, toRoot);
    if (updated !== original) changed = true;
    return updated;
  };
  const document = JSON.parse(content, (_key: string, value: unknown, context?: { source?: string }) => {
    // Keep the original decimal token, including Int64 values and negative zero.
    if (typeof value === 'number') {
      if (context?.source === undefined) throw new Error('The JSON parser did not preserve the original numeric token.');
      return JSON.rawJSON(context.source);
    }
    if (typeof value === 'string') return relocate(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [relocate(key), child]));
    }
    return value;
  });
  return changed ? JSON.stringify(document, null, space) : content;
}

export function relocateJsonText(content: string, fromRoot: string, toRoot: string, { space = 2 } = {}) {
  const updated = relocateJson(content, fromRoot, toRoot, space);
  return updated !== content && content.endsWith('\n') ? updated + '\n' : updated;
}

export function relocateDatabaseText(value: SQLOutputValue, fromRoot: string, toRoot: string) {
  if (typeof value !== 'string' || !value) return value;
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { return relocateJson(value, fromRoot, toRoot); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return relocatePathString(value, fromRoot, toRoot);
}

export function relocateXmlText(content: string, fromRoot: string, toRoot: string) {
  if (typeof content !== 'string' || !content) return content;
  const forms = uniqueSourceForms(fromRoot);
  if (!forms.length) return content;
  const targetNative = escapeXml(stripTrailingSeparators(path.resolve(toRoot)));
  const targetPosix = escapeXml(stripTrailingSeparators(path.resolve(toRoot).replaceAll('\\', '/')));
  const escapedForms = [...new Set(forms.map(escapeXml))].sort((a, b) => b.length - a.length);
  return content.replace(pathPrefixPattern(escapedForms), match => {
    if (match.includes('/') && !match.includes('\\')) return targetPosix;
    return targetNative;
  });
}

export function relocateFileContent(filename: string, content: string, fromRoot: string, toRoot: string) {
  if (/\.json$/iu.test(filename)) return relocateJsonText(content, fromRoot, toRoot);
  return relocateXmlText(content, fromRoot, toRoot);
}
