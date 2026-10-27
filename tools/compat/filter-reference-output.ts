import { isJsonObject } from '../validation/json-object.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const credentialFields = ['AccessToken', 'Password', 'EasyPassword', 'Pw', 'NewPw', 'CurrentPw'];
const credentialNames = new Set(credentialFields.map(name => name.toLowerCase()));
const isBodyField = (name: string) => name === 'body' || name === 'bodytext';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const credential = (value: unknown) => `[credential-sha256:${digest(String(value))}]`;
const isRedactedPlaceholder = (value: unknown) => typeof value === 'string' && /^\[credential-sha256:[a-f0-9]{64}\]$/u.test(value);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function sortedSecrets(secrets: Iterable<string>) {
  return [...secrets].filter(secret => typeof secret === 'string' && secret.length > 0 && !isRedactedPlaceholder(secret))
    .sort((left, right) => right.length - left.length);
}

function secretPattern(orderedSecrets: string[]) {
  if (!orderedSecrets.length) return null;
  return new RegExp(orderedSecrets.map(escapeRegExp).join('|'), 'gu');
}

function replaceSecretsInString(text: string, pattern: RegExp | null) {
  if (!pattern || !text) return text;
  return text.replace(pattern, match => credential(match));
}

export function redactPlainText(text: unknown, secrets: Iterable<string>) {
  const input = String(text ?? '');
  const pattern = secretPattern(sortedSecrets(secrets));
  return replaceSecretsInString(input, pattern);
}

function collectSecrets(value: unknown, secrets: Set<string>, seen = new Set<object>()) {
  if (!value || typeof value !== 'object') return;
  if ('toJSON' in value && typeof value.toJSON === 'function') {
    const jsonValue = value.toJSON();
    if (jsonValue !== value) { collectSecrets(jsonValue, secrets, seen); return; }
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, secrets, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (credentialNames.has(lower) && entry != null && entry !== '' && !isRedactedPlaceholder(entry)) {
      secrets.add(String(entry));
    } else if (typeof entry === 'string') {
      if (lower.includes('authorization')) {
        for (const match of entry.matchAll(/\bToken="([^"]+)"/giu)) {
          if (match[1] && !/^<[^>]+>$/u.test(match[1]) && !isRedactedPlaceholder(match[1])) secrets.add(match[1]);
        }
      } else if ((lower === 'x-emby-token' || lower === 'x-mediabrowser-token') && entry && !isRedactedPlaceholder(entry)) {
        secrets.add(entry);
      }
      if (isBodyField(lower)) {
        try { collectSecrets(JSON.parse(entry), secrets, seen); } catch { /* non-JSON body */ }
      }
    } else if (entry && typeof entry === 'object') {
      collectSecrets(entry, secrets, seen);
    }
  }
}

function redactStructured(value: unknown, pattern: RegExp | null): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return replaceSecretsInString(value, pattern);
  if (!value || typeof value !== 'object') return value;
  if ('toJSON' in value && typeof value.toJSON === 'function') {
    const jsonValue = value.toJSON();
    if (jsonValue !== value) return redactStructured(jsonValue, pattern);
  }
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol')
      ? null : redactStructured(item, pattern));
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    const lower = key.toLowerCase();
    if (credentialNames.has(lower) && entry != null && entry !== '') {
      out[key] = isRedactedPlaceholder(entry) ? entry : credential(entry);
    } else if (typeof entry === 'string' && isBodyField(lower)) {
      let parsed;
      try { parsed = JSON.parse(entry); } catch { parsed = undefined; }
      if (parsed && typeof parsed === 'object') {
        out[key] = JSON.stringify(redactStructured(parsed, pattern));
      } else {
        out[key] = replaceSecretsInString(entry, pattern);
      }
    } else {
      out[key] = redactStructured(entry, pattern);
    }
  }
  return out;
}

/** Preserve media observations; credentials are redacted structurally before JSON serialization. */
export function filterEvidenceJson(value: unknown, secrets = new Set<string>()) {
  collectSecrets(value, secrets);
  const redacted = redactStructured(value, secretPattern(sortedSecrets(secrets)));
  return JSON.stringify(redacted, null, 2) + '\n';
}

/** A private working tree with an explicit report-only publication boundary. */
export async function createPrivateFilterOutput(destination: string) {
  const temporaryParent = path.resolve(tmpdir());
  const temporaryRoot = await mkdtemp(path.join(temporaryParent, 'mm-filter-reference-'));
  const root = path.join(temporaryRoot, 'recording'), secrets = new Set<string>();
  return {
    root,
    addSecret(value: unknown) { if (value) secrets.add(String(value)); },
    publicError(error: unknown) {
      const fields = error !== null && typeof error === 'object' ? error : {};
      const message = redactPlainText('message' in fields ? fields.message ?? error : error, secrets);
      return Object.assign(new Error(message), { name: 'name' in fields ? fields.name ?? 'Error' : 'Error', code: 'code' in fields ? fields.code : undefined });
    },
    async publishAndClose() {
      let reportCount = 0;
      try {
        await mkdir(destination);
        const entries = await readdir(root, { withFileTypes: true }).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        const reports = new Map<string, unknown>();
        for (const entry of entries) {
          if (!entry.isFile() || !/^[a-z][a-z0-9-]*\.(?:json|log)$/u.test(entry.name)) continue;
          const bytes = await readFile(path.join(root, entry.name), 'utf8');
          reports.set(entry.name, entry.name.endsWith('.json') ? JSON.parse(bytes) : bytes);
        }
        // Collect credential values before publishing any text or error log.
        for (const [name, value] of reports) if (name.endsWith('.json')) collectSecrets(value, secrets);
        const artifacts = [];
        for (const [name, value] of reports) {
          if (name === 'provenance.json') continue;
          const text = name.endsWith('.json') ? filterEvidenceJson(value, secrets)
            : redactPlainText(value, secrets);
          await writeFile(path.join(destination, name), text, { flag: 'wx' });
          artifacts.push({ path: name, sha256: digest(text) });
        }
        const provenance = reports.get('provenance.json');
        if (provenance) {
          if (!isJsonObject(provenance)) throw new TypeError('Expected a provenance object.');
          provenance.artifacts = artifacts;
          provenance.publication = { privateInstanceIncluded: false, credentialFields: [...credentialFields],
            credentials: 'sha256-only', mediaObservationsUnchanged: true };
          await writeFile(path.join(destination, 'provenance.json'), filterEvidenceJson(provenance, secrets), { flag: 'wx' });
        }
        reportCount = reports.size;
      } finally {
        const relative = path.relative(temporaryParent, temporaryRoot);
        assert.ok(relative.startsWith('mm-filter-reference-') && !relative.includes(path.sep) && !path.isAbsolute(relative));
        await rm(temporaryRoot, { recursive: true, force: false });
      }
      await writeFile(path.join(destination, 'private-cleanup.json'), JSON.stringify({ privateInstanceRemoved: true,
        publicFilesAreReportsOnly: true, reportCount }, null, 2) + '\n', { flag: 'wx' });
    },
  };
}
