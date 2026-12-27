import { getGlobalDispatcher, type Agent, type Dispatcher } from 'undici';
import type { RequestOptions } from 'node:http';
import type { LookupFunction } from 'node:net';

// Installed plugins can carry a private copy of the SDK and its dependencies.
// Share only transport operations across those module boundaries, never proxy
// configuration, credentials or a handle to another server's state.
export const outboundTransport = Symbol.for('mediamanager.outbound-transport.v1');
export interface OutboundTransport {
  pinned(lookup: LookupFunction, signal?: AbortSignal | null): Agent;
  connection(url: URL, lookup?: LookupFunction | null, signal?: AbortSignal): RequestOptions['createConnection'];
}

export function currentOutboundTransport(): OutboundTransport | undefined {
  const dispatcher: Dispatcher & { [outboundTransport]?(): OutboundTransport | undefined } = getGlobalDispatcher();
  return dispatcher[outboundTransport]?.();
}

/** Storage HTTP uses Node streams to retain the original compressed wire
 * format. Keep the approved DNS lookup on both direct and tunneled reads. */
export function outboundHttpOptions(url: URL, lookup?: LookupFunction | null, signal?: AbortSignal): RequestOptions {
  const createConnection = currentOutboundTransport()?.connection(url, lookup, signal);
  return createConnection ? { createConnection } : { agent: false, ...(lookup && { lookup }) };
}
