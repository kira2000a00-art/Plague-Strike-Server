import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const TOKEN_PATTERN = /^pszs_[A-Za-z0-9_-]{43}$/;
const TOKEN_TTL_MIN = 300;
const TOKEN_TTL_MAX = 2_592_000;

export interface StoredSession {
  id: string;
  accountId: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}
export interface NewSession {
  id: string; accountId: string; tokenHash: string;
  createdAt: Date; expiresAt: Date; absoluteExpiresAt: Date;
}
export interface SessionStore {
  create(session: NewSession): Promise<void>;
  /** A consumed token hash is treated as reuse and must revoke its session atomically. */
  findActiveByTokenHash(tokenHash: string, now: Date): Promise<StoredSession | null>;
  extend(input: { id: string; tokenHash: string; now: Date; expiresAt: Date }): Promise<boolean>;
  rotate(input: { id: string; oldTokenHash: string; newTokenHash: string; now: Date; expiresAt: Date }): Promise<boolean>;
  revoke(input: { id: string; tokenHash: string; now: Date }): Promise<boolean>;
}
export interface SessionConfig {
  store: SessionStore;
  bindingPepper: string;
  idleLifetimeSeconds?: number;
  absoluteLifetimeSeconds?: number;
  now?: () => Date;
}
function digestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
function newToken(): string {
  return `pszs_${randomBytes(32).toString("base64url")}`;
}
export function createSessionService(config: SessionConfig) {
  const now = config.now ?? (() => new Date());
  const idleTtl = config.idleLifetimeSeconds ?? 86_400;
  const absoluteTtl = config.absoluteLifetimeSeconds ?? 2_592_000;
  if (config.bindingPepper.length < 32 || config.bindingPepper.length > 512) throw new TypeError("Session binding pepper must be 32–512 characters.");
  if (!Number.isSafeInteger(idleTtl) || idleTtl < TOKEN_TTL_MIN || idleTtl > TOKEN_TTL_MAX) throw new TypeError("Invalid idle session lifetime.");
  if (!Number.isSafeInteger(absoluteTtl) || absoluteTtl < idleTtl || absoluteTtl > 31_536_000) throw new TypeError("Invalid absolute session lifetime.");

  async function issue(accountId: string) {
    if (!ACCOUNT_PATTERN.test(accountId)) throw new TypeError("Invalid account ID.");
    const issuedAt = now();
    const token = newToken();
    const session: NewSession = {
      id: randomUUID(), accountId, tokenHash: digestToken(token),
      createdAt: issuedAt,
      expiresAt: new Date(Math.min(issuedAt.getTime() + idleTtl * 1000, issuedAt.getTime() + absoluteTtl * 1000)),
      absoluteExpiresAt: new Date(issuedAt.getTime() + absoluteTtl * 1000),
    };
    await config.store.create(session);
    return { token, sessionId: session.id, expiresAt: session.expiresAt.toISOString() };
  }

  async function authenticateToken(token: string) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const current = now();
    const session = await config.store.findActiveByTokenHash(digestToken(token), current);
    if (!session || session.revokedAt || session.expiresAt.getTime() <= current.getTime() ||
        session.absoluteExpiresAt.getTime() <= current.getTime()) return null;
    const binding = createHmac("sha256", config.bindingPepper).update(session.id, "utf8").digest("hex");
    return { accountId: session.accountId, sessionBindingSecret: binding, sessionId: session.id };
  }

  async function extend(token: string) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const current = now();
    const session = await config.store.findActiveByTokenHash(digestToken(token), current);
    if (!session || session.revokedAt || session.expiresAt <= current || session.absoluteExpiresAt <= current) return null;
    const expiresAt = new Date(Math.min(current.getTime() + idleTtl * 1000, session.absoluteExpiresAt.getTime()));
    const updated = await config.store.extend({ id: session.id, tokenHash: digestToken(token), now: current, expiresAt });
    return updated ? { expiresAt: expiresAt.toISOString() } : null;
  }

  async function rotate(token: string) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const current = now();
    const oldTokenHash = digestToken(token);
    const session = await config.store.findActiveByTokenHash(oldTokenHash, current);
    if (!session || session.revokedAt || session.expiresAt <= current || session.absoluteExpiresAt <= current) return null;
    const replacementToken = newToken();
    const expiresAt = new Date(Math.min(current.getTime() + idleTtl * 1000, session.absoluteExpiresAt.getTime()));
    const rotated = await config.store.rotate({
      id: session.id, oldTokenHash, newTokenHash: digestToken(replacementToken), now: current, expiresAt,
    });
    if (!rotated) return null;
    return { token: replacementToken, sessionId: session.id, expiresAt: expiresAt.toISOString() };
  }

  async function revoke(token: string) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return false;
    const current = now();
    const session = await config.store.findActiveByTokenHash(digestToken(token), current);
    if (!session || session.revokedAt) return false;
    return config.store.revoke({ id: session.id, tokenHash: digestToken(token), now: current });
  }
  return { issue, authenticateToken, extend, rotate, revoke };
}

export type SessionService = ReturnType<typeof createSessionService>;

export function createSessionAuthenticator(input: {
  service: Pick<SessionService, "authenticateToken">;
  cookieName: string;
}) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.cookieName)) throw new TypeError("Invalid session cookie name.");
  return async (request: Request) => {
    const authorization = request.headers.get("authorization");
    const cookieHeader = request.headers.get("cookie");
    const cookieMatches = cookieHeader === null
      ? []
      : cookieHeader.split(";").map(value => value.trim())
        .filter(value => value.startsWith(input.cookieName + "="));
    // A duplicated session cookie is ambiguous. Reject it rather than
    // authenticating whichever value happens to appear first in the header.
    if (cookieMatches.length > 1) return null;
    let cookieToken: string | null = null;
    try {
      cookieToken = cookieMatches.length === 1
        ? decodeURIComponent(cookieMatches[0]!.slice(input.cookieName.length + 1))
        : null;
    } catch {
      return null;
    }
    const bearerMatch = authorization?.match(/^Bearer (pszs_[A-Za-z0-9_-]{43})$/);
    const bearerToken = bearerMatch?.[1] ?? null;
    if ((authorization !== null && !bearerToken) || (cookieToken !== null && bearerToken !== null)) return null;
    const token = bearerToken ?? cookieToken;
    if (!token) return null;
    const session = await input.service.authenticateToken(token);
    if (!session) return null;
    return {
      accountId: session.accountId,
      sessionBindingSecret: session.sessionBindingSecret,
      transport: bearerToken ? "bearer" as const : "cookie" as const,
    };
  };
}
