import type { ConfigurationType } from '../../../../src/core/configuration-contract.js';
import { model } from './codecs.mts';

function typed(value: unknown, type: ConfigurationType): unknown {
  if (value == null) return value;
  if (type.kind === 'number' && typeof value === 'bigint') return Number(value);
  if (type.kind === 'number' && typeof value === 'string') {
    const numbers: Record<string, number> = { NaN, Infinity, '-Infinity': -Infinity };
    return numbers[value] ?? value;
  }
  if (type.kind === 'array') return (value as unknown[]).map(entry => typed(entry, type.item!));
  if (type.kind === 'object') {
    const fields = model.definitions[type.reference!].fields;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, entry]) => [name, fields[name] ? typed(entry, fields[name].type) : entry] as const));
  }
  return value;
}

export const configurationValue = (value: unknown, root: string) => typed(value, model.roots[root].type);
export const configurationObservation = (row: { name: unknown; root: string; accepted: unknown; value: unknown; beforeBytes: unknown; afterBytes: unknown; reread: unknown; afterDirectory: unknown }) => ({ name: row.name, root: row.root, accepted: row.accepted,
  value: configurationValue(row.value, row.root), beforeBytes: row.beforeBytes, afterBytes: row.afterBytes,
  reread: configurationValue(row.reread, row.root), afterDirectory: row.afterDirectory });

export const configurationJson = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(entry.toString())
  : typeof entry === 'number' && !Number.isFinite(entry) ? String(entry) : entry, 2) + '\n';

export const namedError = (error: unknown): unknown => error == null || typeof error !== 'object' ? error
  : Array.isArray(error) ? error.map(namedError)
    : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(error), ...(error instanceof Error ? ['name'] : [])])]
      .map(name => [name, namedError((error as Record<string, unknown>)[name])] as const));
