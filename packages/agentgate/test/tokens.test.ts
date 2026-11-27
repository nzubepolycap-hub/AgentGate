import { describe, expect, it } from "vitest";
import { decodeHeader, encodeHeader, buildAuthMessage, parseCaip2 } from "../src/protocol.js";
import { signToken, verifyToken } from "../src/tokens.js";

const secret = "s".repeat(32);

describe("tokens", () => {
  it("round-trips and detects tampering", () => {
    const t = signToken(secret, { a: 1 });
    expect(verifyToken(secret, t)).toEqual({ a: 1 });
    expect(verifyToken("x".repeat(32), t)).toBeNull();
    const [body, mac] = t.split(".");
    expect(verifyToken(secret, `${Buffer.from('{"a":2}').toString("base64url")}.${mac}`)).toBeNull();
    expect(verifyToken(secret, `${body}.`)).toBeNull();
    expect(verifyToken(secret, "garbage")).toBeNull();
    expect(verifyToken(secret, "x".repeat(5000))).toBeNull();
  });
});

describe("protocol helpers", () => {
  it("header encoding handles unicode and rejects junk", () => {
    const v = { s: "héllo ✓", n: 1 };
    expect(decodeHeader(encodeHeader(v))).toEqual(v);
    expect(decodeHeader("%%%")).toBeNull();
    expect(decodeHeader(undefined)).toBeNull();
    expect(decodeHeader("a".repeat(20_000))).toBeNull();
  });
  it("parses CAIP-2", () => {
    expect(parseCaip2("eip155:97")).toBe(97);
    expect(parseCaip2("solana:1")).toBeNull();
    expect(parseCaip2("eip155:0")).toBeNull();
  });
  it("auth message is deterministic and checksums the address", () => {
    const f = { domain: "a.b", address: "0x" + "ab".repeat(20), agentId: null, chainId: 97, nonce: "n", issuedAt: "i", expiresAt: "e" };
    expect(buildAuthMessage(f)).toBe(buildAuthMessage({ ...f }));
    expect(buildAuthMessage(f)).toContain("Agent ID: none");
    expect(buildAuthMessage(f)).toMatch(/Address: 0x[0-9a-fA-F]{40}/);
  });
});
