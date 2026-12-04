import * as fs from 'node:fs/promises';
import { createSecureContext } from 'node:tls';
import { clrTrim } from '../metadata/whitespace.js';
import { failureProperty } from '../core/operation-failure.js';

export interface CertificateFileSystem {
  stat(filename: string): Promise<{ isFile(): boolean }>;
  readFile(filename: string, options: { signal?: AbortSignal }): Promise<Buffer>;
}

export interface CertificateDiagnostic {
  filename: string;
  phase: 'stat' | 'read' | 'parse';
  cancelled: boolean;
  original: unknown;
}

interface CertificateOptions {
  filename?: string | null;
  password?: string | null;
  fileSystem?: CertificateFileSystem;
  signal?: AbortSignal;
  onError?: (error: unknown, diagnostic: CertificateDiagnostic) => unknown;
}

function cancelledFailure(reason: unknown, error: unknown) {
  if (error === reason || (failureProperty(error, 'code') === 'ABORT_ERR' && failureProperty(error, 'cause') === reason)) return reason;
  const keys = ['code', 'status', 'statusCode'] as const;
  const failure: AggregateError & Partial<Record<(typeof keys)[number], unknown>> = new AggregateError(
    [reason, error], 'Certificate loading was cancelled after a file operation failed.', { cause: reason });
  for (const key of keys) {
    const value = failureProperty(reason, key);
    if (value !== undefined) failure[key] = value;
  }
  return failure;
}

export async function loadServerCertificate({ filename, password, fileSystem = fs, signal, onError }: CertificateOptions = {}) {
  signal?.throwIfAborted();
  if (filename == null || clrTrim(filename) === '') return null;
  let phase: CertificateDiagnostic['phase'] = 'stat';
  try {
    let stat;
    try { stat = await fileSystem.stat(filename); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (!signal?.aborted && (code === 'ENOENT' || code === 'ENOTDIR')) return null;
      throw error;
    }
    signal?.throwIfAborted();
    if (!stat.isFile()) return null;
    phase = 'read';
    const pfx = await fileSystem.readFile(filename, { signal });
    signal?.throwIfAborted();
    const options = { pfx, ...(password == null || clrTrim(password) === '' ? {} : { passphrase: password }) };
    phase = 'parse';
    createSecureContext(options);
    signal?.throwIfAborted();
    return options;
  } catch (original) {
    const cancelled = signal?.aborted === true;
    const error = cancelled ? cancelledFailure(signal.reason, original) : original;
    try { await onError?.(error, { filename, phase, cancelled, original }); }
    catch (reportingError) {
      throw new AggregateError([error, reportingError], 'Certificate loading and error reporting failed.', { cause: error });
    }
    if (cancelled) throw error;
    signal?.throwIfAborted();
    return null;
  }
}
