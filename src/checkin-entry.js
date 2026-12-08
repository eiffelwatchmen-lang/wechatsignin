import { randomBytes } from 'node:crypto';
import { readToken } from './public-access.js';

export const entryGracePeriod = 10 * 60 * 1000;
const entryLifetime = 12 * 60 * 60 * 1000;

export function createCheckinEntry({ secure = false, now = Date.now } = {}) {
  const cookie = `${secure ? '__Host-' : ''}checkin-entry`;
  const sessions = new Map();
  const options = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const prune = () => {
    for (const [id, session] of sessions) if (session.expiresAt <= now()) sessions.delete(id);
  };
  setInterval(prune, 60_000).unref();
  return {
    session(req) {
      const session = sessions.get(readToken(req, cookie));
      return session?.expiresAt > now() ? session : null;
    },
    start(req, res, revision) {
      const previous = readToken(req, cookie);
      if (sessions.size >= 10_000 && !sessions.has(previous)) {
        prune();
        if (sessions.size >= 10_000) return false;
      }
      sessions.delete(previous);
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { revision, expiresAt: now() + entryLifetime });
      res.cookie(cookie, id, { ...options, maxAge: entryLifetime });
      return true;
    },
    rotate(previousRevision) {
      const deadline = now() + entryGracePeriod;
      for (const session of sessions.values()) {
        if (session.revision === previousRevision) session.expiresAt = Math.min(session.expiresAt, deadline);
      }
    }
  };
}
