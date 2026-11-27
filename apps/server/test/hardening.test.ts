import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";
import { parseEnv } from "../src/env.js";
import { preflight } from "../src/preflight.js";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const good = {
  RPC_URL: "https://rpc.example.org",
  CHAIN_ID: "97",
  AGENT_ID_COLLECTION: A(1),
  PAYMENT_ASSET: A(2),
  PAY_TO: A(3),
  FACILITATOR_URL: "https://facilitator.example.org",
  GATEWAY_SECRET: "Xk3pQ9vLmW2sRtY7uZbN4cHdJf8aGeV1oIq5",
  ADMIN_TOKEN: "Pq8Zr2Lm9Tx4Wv7Yb3Nc6Hd1Jf5Ga0S",
};

describe("parseEnv hardening", () => {
  it("accepts a sound config", () => {
    expect(parseEnv(good).CHAIN_ID).toBe(97);
  });
  it("rejects placeholder / low-entropy secrets and the zero address", () => {
    expect(() => parseEnv({ ...good, GATEWAY_SECRET: "change-me-to-at-least-32-random-characters" })).toThrow(/GATEWAY_SECRET/);
    expect(() => parseEnv({ ...good, ADMIN_TOKEN: "demo-admin-token-demo-admin-token" })).toThrow(/ADMIN_TOKEN/);
    expect(() => parseEnv({ ...good, GATEWAY_SECRET: "a".repeat(40) })).toThrow(/entropy/);
    expect(() => parseEnv({ ...good, AGENT_ID_COLLECTION: A(0) })).toThrow(/zero address/);
  });
  it("placeholders can be explicitly allowed (demo only)", () => {
    expect(() => parseEnv({ ...good, ADMIN_TOKEN: "demo-admin-token-demo-admin-token" }, { allowPlaceholders: true })).not.toThrow();
  });
  it("treats blank values as unset (env-file style)", () => {
    const e = parseEnv({ ...good, REPUTATION_REGISTRY: "", TIER_REGISTRY: "  ", RELAYER_PRIVATE_KEY: "", PROVIDER_PRIVATE_KEY: "" });
    expect(e.REPUTATION_REGISTRY).toBeUndefined();
    expect(e.TIER_REGISTRY).toBeUndefined();
  });
  it("needs a settlement path and refuses the dev mock on mainnet", () => {
    const { FACILITATOR_URL: _f, ...noFac } = good;
    expect(() => parseEnv(noFac)).toThrow(/FACILITATOR_URL or RELAYER/);
    expect(() => parseEnv({ ...good, CHAIN_ID: "56", AGENT_ID_HAS_NAMEOF: "true" })).toThrow(/mock/);
  });
  it("never echoes secret values in errors", () => {
    try {
      parseEnv({ ...good, GATEWAY_SECRET: "short" });
    } catch (e) {
      expect((e as Error).message).not.toContain("short");
    }
  });
});

function fakeClient(over: Partial<Record<string, any>> = {}) {
  return {
    getChainId: vi.fn(async () => 97),
    getCode: vi.fn(async () => "0x6080"),
    readContract: vi.fn(async () => 6),
    ...over,
  } as unknown as PublicClient;
}

describe("preflight", () => {
  const env = parseEnv(good);
  it("passes on a consistent chain", async () => {
    expect(await preflight(env, fakeClient())).toEqual([]);
  });
  it("catches wrong chain, missing code and decimals mismatch", async () => {
    expect((await preflight(env, fakeClient({ getChainId: async () => 56 }))).join()).toMatch(/chain 56/);
    expect((await preflight(env, fakeClient({ getCode: async () => "0x" }))).join()).toMatch(/no contract code/);
    expect((await preflight(env, fakeClient({ readContract: async () => 18 }))).join()).toMatch(/18 decimals/);
  });
  it("fails loudly when the RPC is down", async () => {
    await expect(preflight(env, fakeClient({ getChainId: async () => { throw new Error("ECONNREFUSED"); } }))).rejects.toThrow(/RPC unreachable/);
  });
});
