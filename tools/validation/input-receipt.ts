import { createHash } from 'node:crypto';
import { isJsonObject } from './json-object.ts';

export const currentInputSchemaVersion = 1;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const receiptFields = new Set(['schemaVersion', 'scope', 'entries', 'services', 'tools', 'systemFonts',
  'preflightReady', 'currentReleaseInputReady', 'entriesSha256']);
const entryFields = new Set(['filename', 'required', 'requiredReasons', 'available', 'kind', 'bytes', 'sha256',
  'entries', 'entriesSha256', 'files', 'target', 'package', 'resolvedTarget', 'targetKind', 'targetSha256',
  'error', 'errorCode', 'expectedDigests', 'expectedDigestMatched', 'invalidExpectedDigest']);
const digestPattern = /^[a-f0-9]{64}$/iu;

function validEntry(entry: unknown): entry is Record<string, unknown> & { required: true, available: boolean } {
  if (!isJsonObject(entry) || entry.required !== true || typeof entry.available !== 'boolean'
    || typeof entry.filename !== 'string' || !entry.filename.length || Object.keys(entry).some(key => !entryFields.has(key))
    || !Array.isArray(entry.requiredReasons) || !entry.requiredReasons.length
    || entry.requiredReasons.some(reason => typeof reason !== 'string' || !reason.length)
    || new Set(entry.requiredReasons).size !== entry.requiredReasons.length) return false;
  if (entry.available) {
    if (entry.kind === 'file') {
      if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
        || typeof entry.sha256 !== 'string' || !digestPattern.test(entry.sha256)) return false;
    } else {
      const members = entry.kind === 'directory' ? entry.entries : entry.kind === 'designated-source-files' ? entry.files : null;
      if (!Array.isArray(members) || entry.entriesSha256 !== hash(JSON.stringify(members))) return false;
    }
  }
  const hasExpected = Object.hasOwn(entry, 'expectedDigests');
  if (hasExpected !== Object.hasOwn(entry, 'expectedDigestMatched')) return false;
  if (Object.hasOwn(entry, 'invalidExpectedDigest') && entry.invalidExpectedDigest !== true) return false;
  if (!hasExpected) return !Object.hasOwn(entry, 'invalidExpectedDigest');
  if (!Array.isArray(entry.expectedDigests) || !entry.expectedDigests.every(value => typeof value === 'string' && digestPattern.test(value))) return false;
  const actual = entry.sha256 ?? entry.entriesSha256;
  const matched = entry.invalidExpectedDigest !== true
    && entry.expectedDigests.every(value => value === actual);
  return entry.expectedDigestMatched === matched;
}

export function currentEntriesReady(entries: unknown, preflightReady: unknown) {
  return preflightReady === true && Array.isArray(entries) && entries.length > 0 && entries.every(entry => validEntry(entry)
    && entry.available === true && entry.invalidExpectedDigest !== true && entry.expectedDigestMatched !== false);
}

export function currentInputProjection(receipt: unknown) {
  if (!isJsonObject(receipt) || receipt.schemaVersion !== currentInputSchemaVersion || !Array.isArray(receipt.entries) || !receipt.entries.length
    || !Array.isArray(receipt.services) || !Array.isArray(receipt.tools)
    || typeof receipt.preflightReady !== 'boolean' || typeof receipt.currentReleaseInputReady !== 'boolean'
    || Object.keys(receipt).some(name => !receiptFields.has(name))
    || !receipt.entries.every(validEntry)) return null;
  const ready = currentEntriesReady(receipt.entries, receipt.preflightReady);
  if (receipt.currentReleaseInputReady !== ready) return null;
  return { entries: receipt.entries, services: receipt.services, tools: receipt.tools,
    ...(Object.hasOwn(receipt, 'systemFonts') ? { systemFonts: receipt.systemFonts } : {}),
    preflightReady: receipt.preflightReady, currentReleaseInputReady: receipt.currentReleaseInputReady };
}

export function currentInputDigest(receipt: unknown) {
  const projection = currentInputProjection(receipt);
  return projection ? hash(JSON.stringify(projection)) : null;
}

export function validCurrentInputReceipt(receipt: unknown) {
  return isJsonObject(receipt) && typeof receipt.entriesSha256 === 'string' && /^[a-f0-9]{64}$/u.test(receipt.entriesSha256)
    && currentInputDigest(receipt) === receipt.entriesSha256;
}
