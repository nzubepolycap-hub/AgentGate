import { createHmac, timingSafeEqual } from "node:crypto";

const b64u = (b: Buffer) => b.toString("base64url");

/** Compact HMAC-SHA256 signed JSON token: `base64url(payload).base64url(mac)`. */
export function signToken(secret: Uint8Array | string, payload: object): string {
  const body = b64u(Buffer.from(JSON.stringify(payload)));
  const mac = createHmac("sha256", secret).update(body).digest();
  return `${body}.${b64u(mac)}`;
}

/** Constant-time verify; returns the parsed payload or `null` if tampered/malformed. */
export function verifyToken<T extends object>(secret: Uint8Array | string, token: string): T | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const i = token.indexOf(".");
  if (i <= 0 || i === token.length - 1) return null;
  const body = token.slice(0, i);
  const given = Buffer.from(token.slice(i + 1), "base64url");
  const expected = createHmac("sha256", secret).update(body).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}
