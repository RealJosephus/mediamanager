import assert from 'node:assert/strict';
import type { Server } from 'node:net';

export function listeningPort(server: Pick<Server, 'address'>): number {
  const address = server.address();
  assert.ok(address && typeof address !== 'string', 'Expected a server listening on a TCP port.');
  return address.port;
}
