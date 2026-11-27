import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress, type PublicClient } from "viem";
import { Gateway, MemoryStore, eip3009TypedData, parseUnits } from "agentgate";
import type { IdentityProvider, TierTable } from "agentgate";
import { agentGate } from "agentgate/hono";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

const PAY_TO = "0x00000000000000000000000000000000000000b2" as const;
const ASSET = "0x00000000000000000000000000000000000000a1" as const;
const TABLE: TierTable = {
  tiers: [{ name: "verified", minScore: 0, priceAtomic: parseUnits("0.01"), rateLimitPerMin: 100 }],
  anonymous: { reject: false, priceAtomic: parseUnits("0.05"), rateLimitPerMin: 100 },
  flagDemotion: 1,
};

async function boot(envOver: Record<string, string> = {}) {
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  const identity: IdentityProvider = {
    async resolve(a) {
      return a.toLowerCase() === address.toLowerCase() ? { hasAgentId: true, agentId: 3n, name: null } : { hasAgentId: false, agentId: null, name: null };
    },
  };
  const facilitator = {
    async verify(p: any, req: any) {
      const a = p.payload.authorization;
      const who = await recoverTypedDataAddress({ ...eip3009TypedData(a, req), signature: p.payload.signature });
      return who.toLowerCase() === a.from.toLowerCase() ? { isValid: true, payer: a.from } : { isValid: false, invalidReason: "invalid_signature" };
    },
    async settle(_p: any, req: any) {
      return { success: true, transaction: "0x" + "ee".repeat(32), network: req.network };
    },
  };
  const gw = new Gateway({
    chainId: 97,
    secret: "m".repeat(40),
    client: { getCode: async () => "0x" } as unknown as PublicClient,
    identity,
    store: new MemoryStore(),
    tiers: TABLE,
    domain: "api.test",
    payment: { chainId: 97, asset: ASSET, tokenName: "USD Coin", tokenVersion: "2", payTo: PAY_TO, facilitator },
  });
  const app = new Hono();
  app.use("/api/data", agentGate(gw));
  app.use("/api/big", agentGate(gw));
  app.get("/api/data", (c) => c.json({ hello: "agent", tier: c.get("agent").tier }));
  app.get("/api/big", (c) => c.text("x".repeat(5000)));
  app.get("/api/passport/:id", (c) => c.json({ id: c.req.param("id"), tier: "trusted" }));
  const fetchImpl = async (input: any, init?: any) => app.request(String(input), init);

  const cfg = loadConfig({
    AGENT_PRIVATE_KEY: key,
    AGENT_ID: "3",
    AGENTGATE_ALLOWED_HOSTS: "api.test",
    AGENTGATE_MAX_PAYMENT_ATOMIC: "20000",
    AGENTGATE_BUDGET_ATOMIC: "25000",
    AGENTGATE_PASSPORT_URL: "https://api.test",
    AGENTGATE_MAX_RESPONSE_BYTES: "1024",
    ...envOver,
  });
  const { server } = createServer(cfg, { fetch: fetchImpl as any });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    const t = r.content[0].text as string;
    let json: any;
    try {
      json = JSON.parse(t);
    } catch {
      json = null;
    }
    return { isError: !!r.isError, text: t, json };
  };
  return { call, client, address };
}

describe("loadConfig", () => {
  const base = { AGENT_PRIVATE_KEY: "0x" + "1".repeat(64), AGENTGATE_ALLOWED_HOSTS: "a.b", AGENTGATE_MAX_PAYMENT_ATOMIC: "1" };
  it("requires explicit hosts and a payment cap, and never echoes the key", () => {
    expect(() => loadConfig({})).toThrow(/AGENT_PRIVATE_KEY/);
    expect(() => loadConfig({ ...base, AGENTGATE_ALLOWED_HOSTS: "" })).toThrow(/ALLOWED_HOSTS/);
    expect(() => loadConfig({ ...base, AGENTGATE_MAX_PAYMENT_ATOMIC: "-1" })).toThrow(/MAX_PAYMENT/);
    try {
      loadConfig({ ...base, AGENT_PRIVATE_KEY: "0xSECRETSECRET" });
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRETSECRET");
    }
    expect(loadConfig(base).AGENTGATE_MAX_PAYMENT_ATOMIC).toBe(1n);
  });
});

describe("agentgate MCP server", () => {
  it("lists its tools", async () => {
    const { client } = await boot();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["agentgate_fetch", "agentgate_passport", "agentgate_whoami"]);
  });

  it("whoami reports identity and budget", async () => {
    const { call, address } = await boot();
    const r = await call("agentgate_whoami");
    expect(r.json).toMatchObject({ address, agentId: "3", remainingBudgetAtomic: "25000", spentAtomic: "0" });
  });

  it("fetch authenticates, pays and reports the receipt", async () => {
    const { call } = await boot();
    const r = await call("agentgate_fetch", { url: "https://api.test/api/data" });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ status: 200, tier: "verified", paidAtomic: "10000", remainingBudgetAtomic: "15000" });
    expect(r.json.paymentTx).toMatch(/^0x/);
    expect(JSON.parse(r.json.body)).toEqual({ hello: "agent", tier: "verified" });
  });

  it("stops spending when the budget is exhausted", async () => {
    const { call } = await boot();
    await call("agentgate_fetch", { url: "https://api.test/api/data" });
    await call("agentgate_fetch", { url: "https://api.test/api/data" });
    const r = await call("agentgate_fetch", { url: "https://api.test/api/data" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("budget_exceeded");
  });

  it("refuses hosts outside the allowlist", async () => {
    const { call } = await boot();
    const r = await call("agentgate_fetch", { url: "https://evil.test/api/data" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("host_not_allowed");
  });

  it("does not let the model forge identity/payment headers", async () => {
    const { call } = await boot();
    for (const h of ["payment-signature", "AgentGate-Auth", "authorization", "Cookie"]) {
      const r = await call("agentgate_fetch", { url: "https://api.test/api/data", headers: { [h]: "x" } });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("cannot be set");
    }
  });

  it("truncates large bodies", async () => {
    const { call } = await boot({ AGENTGATE_MAX_PAYMENT_ATOMIC: "100000", AGENTGATE_BUDGET_ATOMIC: "1000000" });
    const r = await call("agentgate_fetch", { url: "https://api.test/api/big" });
    expect(r.json.truncated).toBe(true);
    expect(r.json.body.length).toBe(1024);
  });

  it("passport lookup validates input and proxies the lookup", async () => {
    const { call } = await boot();
    const ok = await call("agentgate_passport", { agent: "alice.ai" });
    expect(ok.json).toEqual({ id: "alice.ai", tier: "trusted" });
    await expect(call("agentgate_passport", { agent: "../../etc/passwd" })).resolves.toMatchObject({ isError: true });
  });
});
