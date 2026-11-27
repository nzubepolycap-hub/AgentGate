import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { recoverTypedDataAddress, type Address, type PublicClient } from "viem";
import { Gateway, MemoryStore, StaticReputationProvider, eip3009TypedData, parseUnits } from "agentgate";
import type { Facilitator, IdentityProvider, TierTable } from "agentgate";
import { agentGate } from "agentgate/hono";
import { AgentGateClient, AgentGateError, signerFromPrivateKey } from "../src/index.js";

const ASSET = "0x00000000000000000000000000000000000000a1" as Address;
const PAY_TO = "0x00000000000000000000000000000000000000b2" as Address;
const TABLE: TierTable = {
  tiers: [
    { name: "verified", minScore: 0, priceAtomic: parseUnits("0.01"), rateLimitPerMin: 100 },
    { name: "trusted", minScore: 50, priceAtomic: parseUnits("0.005"), rateLimitPerMin: 100 },
  ],
  anonymous: { reject: false, priceAtomic: parseUnits("0.05"), rateLimitPerMin: 100 },
  flagDemotion: 1,
};

/** Facilitator that really checks the EIP-3009 signature (no chain needed). */
function verifyingFacilitator(): Facilitator & { settled: number } {
  const f = {
    settled: 0,
    async verify(p: any, req: any) {
      const a = p.payload.authorization;
      const recovered = await recoverTypedDataAddress({ ...eip3009TypedData(a, req), signature: p.payload.signature });
      if (recovered.toLowerCase() !== a.from.toLowerCase()) return { isValid: false, invalidReason: "invalid_signature" };
      if (BigInt(a.value) !== BigInt(req.amount)) return { isValid: false, invalidReason: "invalid_amount" };
      return { isValid: true, payer: a.from };
    },
    async settle(_p: any, req: any) {
      f.settled++;
      return { success: true, transaction: "0x" + "cd".repeat(32), network: req.network };
    },
  };
  return f;
}

function setup() {
  const holders = new Map<string, bigint>();
  const identity: IdentityProvider = {
    async resolve(address, claimed) {
      const id = holders.get(address.toLowerCase());
      if (id === undefined || (claimed != null && claimed !== id)) return { hasAgentId: false, agentId: null, name: null };
      return { hasAgentId: true, agentId: id, name: null };
    },
  };
  const facilitator = verifyingFacilitator();
  const store = new MemoryStore();
  const gw = new Gateway({
    chainId: 97,
    secret: "z".repeat(40),
    client: { getCode: async () => "0x" } as unknown as PublicClient,
    identity,
    reputation: new StaticReputationProvider(new Map([[2n, 90]])),
    store,
    tiers: TABLE,
    domain: "api.test",
    payment: { chainId: 97, asset: ASSET, tokenName: "USD Coin", tokenVersion: "2", payTo: PAY_TO, facilitator },
  });
  const app = new Hono();
  app.use("/api/*", agentGate(gw));
  app.get("/api/data", (c) => c.json({ tier: c.get("agent").tier }));
  app.post("/api/echo", async (c) => c.json({ got: await c.req.text() }));
  app.get("/api/boom", () => {
    throw new Error("x");
  });
  const fetchImpl = vi.fn(async (input: any, init?: any) => app.request(String(input), init));
  const key = generatePrivateKey();
  const signer = signerFromPrivateKey(key);
  const mk = (over: Partial<ConstructorParameters<typeof AgentGateClient>[0]> = {}) =>
    new AgentGateClient({ signer, agentId: 1n, policy: { maxPerRequestAtomic: parseUnits("0.1") }, fetch: fetchImpl as any, ...over });
  holders.set(signer.address.toLowerCase(), 1n);
  return { mk, signer, holders, facilitator, fetchImpl, store, gw };
}

const URL_ = "https://api.test/api/data";

describe("AgentGateClient", () => {
  it("authenticates, pays the tier price and returns data with a receipt", async () => {
    const { mk, facilitator } = setup();
    const c = mk();
    const r = await c.request(URL_);
    expect(r.response.status).toBe(200);
    expect(await r.response.json()).toEqual({ tier: "verified" });
    expect(r.paidAtomic).toBe(10_000n); // verified price, NOT the 50_000 anonymous price
    expect(r.receipt?.success).toBe(true);
    expect(facilitator.settled).toBe(1);
    expect(c.spent()).toBe(10_000n);
  });

  it("reuses the session: the second call skips the challenge round", async () => {
    const { mk, fetchImpl } = setup();
    const c = mk();
    await c.request(URL_);
    fetchImpl.mockClear();
    await c.request(URL_);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // 402 -> paid retry (no re-auth)
  });

  it("reputation lowers the price", async () => {
    const { mk, holders, signer } = setup();
    holders.set(signer.address.toLowerCase(), 2n);
    const r = await mk({ agentId: 2n }).request(URL_);
    expect(r.tier).toBe("trusted");
    expect(r.paidAtomic).toBe(5_000n);
  });

  it("enforces the per-request cap before signing anything", async () => {
    const { mk, facilitator } = setup();
    const c = mk({ policy: { maxPerRequestAtomic: 1_000n } });
    await expect(c.request(URL_)).rejects.toMatchObject({ code: "price_exceeds_cap" });
    expect(facilitator.settled).toBe(0);
    expect(c.spent()).toBe(0n);
  });

  it("enforces the rolling budget", async () => {
    const { mk } = setup();
    const c = mk({ policy: { maxPerRequestAtomic: 100_000n, budgetAtomic: 25_000n } });
    await c.request(URL_);
    await c.request(URL_);
    await expect(c.request(URL_)).rejects.toMatchObject({ code: "budget_exceeded" });
    expect(c.remainingBudget()).toBe(5_000n);
  });

  it("budget window rolls over", async () => {
    const { mk } = setup();
    let t = 1_800_000_000_000;
    const c = mk({ now: () => t, policy: { maxPerRequestAtomic: 100_000n, budgetAtomic: 10_000n, budgetWindowMs: 1000 } });
    await c.request(URL_);
    await expect(c.request(URL_)).rejects.toMatchObject({ code: "budget_exceeded" });
    t += 2000;
    await expect(c.request(URL_)).resolves.toBeTruthy();
  });

  it("honours allowedPayTo / allowedNetworks / autoPay=false", async () => {
    const { mk } = setup();
    await expect(mk({ policy: { maxPerRequestAtomic: 1_000_000n, allowedPayTo: ["0x00000000000000000000000000000000000000ff"] } }).request(URL_)).rejects.toMatchObject({ code: "no_acceptable_payment" });
    await expect(mk({ policy: { maxPerRequestAtomic: 1_000_000n, allowedNetworks: ["eip155:56"] } }).request(URL_)).rejects.toMatchObject({ code: "no_acceptable_payment" });
    await expect(mk({ policy: { maxPerRequestAtomic: 1_000_000n, autoPay: false } }).request(URL_)).rejects.toMatchObject({ code: "payment_disabled" });
  });

  it("refuses challenges issued for a different host (anti-phishing)", async () => {
    const { mk, fetchImpl } = setup();
    // A server on evil.test serving a challenge minted for api.test
    const evil = vi.fn(async (input: any, init?: any) => {
      const res = await fetchImpl(String(input).replace("evil.test", "api.test"), init);
      return res;
    });
    const c = mk({ fetch: evil as any });
    await expect(c.request("https://evil.test/api/data")).rejects.toMatchObject({ code: "challenge_domain_mismatch" });
  });

  it("restricts hosts and unreplayable bodies", async () => {
    const { mk } = setup();
    await expect(mk({ allowedHosts: ["only.test"] }).request(URL_)).rejects.toMatchObject({ code: "host_not_allowed" });
    await expect(mk().request("https://api.test/api/echo", { method: "POST", body: new ReadableStream() as any })).rejects.toBeInstanceOf(AgentGateError);
  });

  it("replays POST bodies across the handshake", async () => {
    const { mk } = setup();
    const r = await mk().request("https://api.test/api/echo", { method: "POST", body: "hello" });
    expect(await r.response.json()).toEqual({ got: "hello" });
  });

  it("recovers when the session expires mid-conversation", async () => {
    const { mk } = setup();
    const c = mk();
    await c.request(URL_);
    (c as any).sessions.set("https://api.test", "garbage.token");
    const r = await c.request(URL_);
    expect(r.response.status).toBe(200);
  });

  it("an agent with no Agent ID is served at the anonymous price", async () => {
    const { mk, holders, signer } = setup();
    holders.delete(signer.address.toLowerCase());
    const r = await mk().request(URL_);
    expect(r.tier).toBe("anonymous");
    expect(r.paidAtomic).toBe(50_000n);
  });

  it("does not count failed handler calls as confirmed spend but keeps them pending (conservative)", async () => {
    const { mk, facilitator } = setup();
    const c = mk();
    const r = await c.request("https://api.test/api/boom");
    expect(r.response.status).toBe(500);
    expect(facilitator.settled).toBe(0);
    expect(r.paidAtomic).toBe(0n);
    expect(c.spent()).toBe(10_000n); // authorisation still valid for a few seconds
  });

  it("uses a random signer-bound nonce per payment", async () => {
    const { mk, fetchImpl } = setup();
    const c = mk();
    await c.request(URL_);
    await c.request(URL_);
    const nonces = fetchImpl.mock.calls
      .map(([, init]: any) => new Headers(init?.headers).get("payment-signature"))
      .filter(Boolean)
      .map((h) => JSON.parse(atob(h!)).payload.authorization.nonce);
    expect(new Set(nonces).size).toBe(2);
  });
});

