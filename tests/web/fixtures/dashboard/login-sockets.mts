import assert from 'node:assert/strict';
import type { Page, WebSocket } from 'playwright';

const refusal = 'Error during WebSocket handshake: Unexpected response code: 403';

// The SDK subscribes before the sign-in form has a token. Match a diagnostic
// to an actual empty upgrade on this page and require the subsequent login
// to have a live, authenticated socket on the very same server.
export function observeLoginSockets(page: Page, origin: string) {
  const endpoint = origin.replace(/^http/u, 'ws') + '/socket';
  const attempts: { closed: boolean; refused: boolean; frames: number }[] = [];
  const authenticated = new Set<WebSocket>();
  const messages: number[] = [];
  let signedIn = false;
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin && url.pathname.toLowerCase() === '/users/authenticatebyname'
        && response.request().method() === 'POST' && response.status() === 200) signedIn = true;
  });
  page.on('websocket', socket => {
    if (socket.url() === endpoint) {
      if (signedIn) return;
      const attempt = { closed: false, refused: false, frames: 0 };
      attempts.push(attempt);
      socket.on('close', () => { attempt.closed = true; });
      socket.on('socketerror', message => { attempt.refused = message === refusal; });
      socket.on('framereceived', () => { attempt.frames++; });
      socket.on('framesent', () => { attempt.frames++; });
      return;
    }
    const url = new URL(socket.url());
    if (url.origin + url.pathname !== endpoint || !url.searchParams.has('ApiKey')) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('ForceKeepAlive')) return;
      const frame = JSON.parse(payload);
      if (frame.MessageType === 'ForceKeepAlive' && frame.Data === 60) authenticated.add(socket);
    });
  });
  return {
    consoleError(text: string, index: number) {
      if (text === "WebSocket connection to '" + endpoint + "' failed: " + refusal) messages.push(index);
    },
    verify(token: string) {
      assert.ok(signedIn && token);
      assert.equal(attempts.length, messages.length, 'Each pre-login denial must match a tokenless browser upgrade');
      for (const attempt of attempts) assert.deepEqual(attempt, { closed: true, refused: true, frames: 0 });
      assert.ok([...authenticated].some(socket => !socket.isClosed()
        && new URL(socket.url()).searchParams.get('ApiKey') === token), 'The current account must receive a keepalive');
      return messages;
    },
  };
}
