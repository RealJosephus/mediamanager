import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthorizationInfo } from '../core/authorization.js';

// The Emby player loads each frame as a CSS image, without an Authorization
// header. Grant one time point on one version. A tag contains no user token,
// and only the active authentication service can issue or verify a grant.
export class ThumbnailTickets {
  #secret = randomBytes(32);
  #sessions = new WeakMap<AuthorizationInfo, { key: string; user: string }>();

  attach(auth: AuthorizationInfo, id: number, user = '') {
    this.#sessions.set(auth, { key: (user ? 'd' : 'k') + id, user });
  }

  #signature(prefix: string, scope: string, ticks: number, token: string, user: string) {
    return createHmac('sha256', this.#secret).update(JSON.stringify([prefix, scope, ticks, token, user])).digest('base64url');
  }

  signer(auth: AuthorizationInfo, scope: string, width: number, now: Date) {
    const session = this.#sessions.get(auth), token = auth.Token;
    if (!session || !token || !auth.IsAuthenticated) return;
    const prefix = ['p1', session.key, width, Math.floor(now.getTime() / 1000) + 12 * 3600].join('.');
    return (ticks: number) => prefix + '.' + this.#signature(prefix, scope, ticks, token, session.user);
  }

  inspect(tag: string, scope: string, ticks: number, now: Date) {
    const match = /^p1\.([dk])(-?\d{1,10})\.(\d{1,6})\.(\d{1,12})\.([\w-]{43})$/u.exec(tag);
    if (!match || Number(match[4]) * 1000 <= now.getTime()) return;
    const id = Number(match[2]), width = Number(match[3]);
    if (id > 2147483647 || id < -2147483648 || !width) return;
    const prefix = tag.slice(0, -44);
    const verify = (token: string, user = '') => timingSafeEqual(Buffer.from(match[5]),
      Buffer.from(this.#signature(prefix, scope, ticks, token, user)));
    const matches = (auth: AuthorizationInfo) => {
      const session = this.#sessions.get(auth);
      return session?.key === match[1] + match[2] && !!auth.Token && auth.IsAuthenticated && verify(auth.Token, session.user);
    };
    return { id, width, apiKey: match[1] === 'k', verify, matches };
  }
}
