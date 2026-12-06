import { validateInstanceStateSnapshot, validateWriteBarrierSnapshot } from './instance-state.js';

export type CapturePhase = 'pre' | 'post';
type CaptureCheck = (phase: CapturePhase) => unknown;
type StoppedReceipt = Readonly<Record<string, unknown>>;
type CaptureSessionRecord = { kind: 'isolated-offline-copy'; assertHeld: CaptureCheck } |
  { kind: 'stopped-service'; assertStopped: CaptureCheck; receipt: StoppedReceipt };
type CaptureProof = Readonly<{ identityDigest: string; recordedAt: string }>;
export type CaptureEvidence = CaptureProof & (
  | Readonly<{ kind: 'isolated-offline-copy'; isolatedCopy: Readonly<{
    owner: Readonly<{ kind: 'test-fixture'; id: string }>;
    source: Readonly<{ identityDigest: string; serverId: string }>;
  }> }>
  | Readonly<{ kind: 'stopped-service'; ownedProcess: Readonly<{
    pid: number;
    shutdown: Readonly<{ kind: 'http'; statusCode: 204 }>;
    forced: false;
    exitCode: 0;
    signalCode: null;
    stopped: true;
  }> }>
);
export interface CaptureSession { readonly evidence: CaptureEvidence }
interface CaptureOptions { instanceState: unknown; recordedAt?: string }
type OfflineCaptureOptions = CaptureOptions & { ownerId: string; assertHeld: CaptureCheck };
type StoppedCaptureOptions = CaptureOptions & { receipt: unknown; assertStopped: CaptureCheck };

const sessions = new WeakMap<CaptureSession, CaptureSessionRecord & CaptureSession>();
const receiptKeys = ['pid', 'shutdownStatus', 'forced', 'exitCode', 'signalCode', 'stopped'];

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`Invalid ${label}`);
  return Object(value);
}

function exactOptions(options: unknown, required: readonly string[], optional: readonly string[], label: string): void {
  const record = plainRecord(options, label);
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(record);
  if (required.some(key => !Object.hasOwn(record, key)) || keys.some(key => !allowed.has(key))) {
    throw new TypeError(`Invalid ${label} options`);
  }
}

function exactReceipt(receipt: unknown): StoppedReceipt {
  const record = plainRecord(receipt, 'stopped-service receipt');
  const keys = Object.keys(record).sort();
  const expected = [...receiptKeys].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError('Invalid stopped-service receipt');
  }
  return record;
}

function deepFreeze<Value>(value: Value, visited = new WeakSet<object>()): Value {
  if (!value || typeof value !== 'object' || visited.has(value)) return value;
  visited.add(value);
  const children: readonly unknown[] = Object.values(value);
  for (const child of children) deepFreeze(child, visited);
  return Object.freeze(value);
}

function createSession(evidence: unknown, instanceState: unknown, record: CaptureSessionRecord): CaptureSession {
  const validated = deepFreeze(validateWriteBarrierSnapshot(evidence, instanceState));
  const session = Object.freeze({ evidence: validated });
  sessions.set(session, { ...record, evidence: validated });
  return session;
}

/** Create a live capability for a test-owned, isolated offline instance copy. */
export function createIsolatedOfflineCopyCaptureSession(options: OfflineCaptureOptions): CaptureSession {
  exactOptions(options, ['instanceState', 'ownerId', 'assertHeld'], ['recordedAt'], 'isolated capture session');
  const { ownerId, assertHeld } = options;
  if (typeof assertHeld !== 'function') throw new TypeError('Isolated capture session assertHeld must be a function');
  const state = validateInstanceStateSnapshot(options.instanceState);
  const evidence = {
    kind: 'isolated-offline-copy' as const,
    identityDigest: state.identity.digest,
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    isolatedCopy: {
      owner: { kind: 'test-fixture', id: ownerId },
      source: { identityDigest: state.identity.digest, serverId: state.identity.serverId },
    },
  };
  return createSession(evidence, state, { kind: evidence.kind, assertHeld });
}

/** Create a live capability bound to one clean shutdown receipt from an owned native process. */
export function createStoppedServiceCaptureSession(options: StoppedCaptureOptions): CaptureSession {
  exactOptions(options, ['instanceState', 'receipt', 'assertStopped'], ['recordedAt'], 'stopped-service capture session');
  if (typeof options.assertStopped !== 'function') throw new TypeError('Stopped-service assertStopped must be a function');
  const state = validateInstanceStateSnapshot(options.instanceState);
  const receipt = deepFreeze(structuredClone(exactReceipt(options.receipt)));
  const evidence = {
    kind: 'stopped-service' as const,
    identityDigest: state.identity.digest,
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    ownedProcess: {
      pid: receipt.pid,
      shutdown: { kind: 'http', statusCode: receipt.shutdownStatus },
      forced: receipt.forced,
      exitCode: receipt.exitCode,
      signalCode: receipt.signalCode,
      stopped: receipt.stopped,
    },
  };
  return createSession(evidence, state, { kind: evidence.kind, assertStopped: options.assertStopped, receipt });
}

function assertSameReceipt(actual: unknown, expected: StoppedReceipt): void {
  const observed = exactReceipt(actual);
  if (receiptKeys.some(key => !Object.is(observed[key], expected[key]))) {
    throw new Error('Stopped-service assertStopped did not return the bound shutdown receipt');
  }
}

/** Revalidate a branded session and its live hold before either capture boundary. */
export async function assertCaptureSessionHeld(session: CaptureSession, instanceState: unknown, phase: CapturePhase): Promise<CaptureEvidence> {
  if (!['pre', 'post'].includes(phase)) throw new TypeError('Capture session phase must be pre or post');
  const record = sessions.get(session);
  if (!record) throw new TypeError('A branded capture session is required');
  validateWriteBarrierSnapshot(record.evidence, instanceState);
  if (record.kind === 'isolated-offline-copy') await record.assertHeld(phase);
  else {
    const receipt = await record.assertStopped(phase);
    assertSameReceipt(receipt, record.receipt);
  }
  validateWriteBarrierSnapshot(record.evidence, instanceState);
  return structuredClone(record.evidence);
}
