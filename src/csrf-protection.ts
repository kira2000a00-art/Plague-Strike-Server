import { createHmac, timingSafeEqual } from "node:crypto";

const SESSION_BINDING_PATTERN = /^[a-f0-9]{64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface CsrfSession {
  sessionBindingSecret: string;
}

export function createCsrfProtection(config: { secret: string; headerName?: string }) {
  if (typeof config.secret !== "string" || config.secret.length < 32 || config.secret.length > 512) {
    throw new TypeError("CSRF secret must contain from 32 to 512 characters.");
  }
  const headerName = (config.headerName ?? "x-psz-csrf").toLowerCase();
  if (!/^x-[a-z0-9-]{3,60}$/.test(headerName)) throw new TypeError("Invalid CSRF header name.");

  function issue(sessionBindingSecret: string): string {
    if (!SESSION_BINDING_PATTERN.test(sessionBindingSecret)) throw new TypeError("Invalid session binding.");
    return createHmac("sha256", config.secret)
      .update("psz-csrf-v1\0", "utf8")
      .update(sessionBindingSecret, "utf8")
      .digest("base64url");
  }

  function verify(request: Request, session: CsrfSession): boolean {
    const supplied = request.headers.get(headerName);
    if (typeof supplied !== "string" || !TOKEN_PATTERN.test(supplied) ||
        !SESSION_BINDING_PATTERN.test(session.sessionBindingSecret)) return false;
    const expected = Buffer.from(issue(session.sessionBindingSecret), "base64url");
    const actual = Buffer.from(supplied, "base64url");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  return { issue, verify, headerName };
}
