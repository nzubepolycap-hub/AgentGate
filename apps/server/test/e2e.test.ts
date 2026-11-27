import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SqliteStore } from "agentgate/sqlite";
import { AgentGateClient, signerFromPrivateKey } from "agentgate-client";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { ANVIL_KEYS, deployAll, startAnvil } from "../scripts/chain.js";

// Test-only: treat response JSON as loosely typed.
declare global {
  interface Response {
    json(): Promise<any>;
  }
}

const PORT = 18555;
const ADMIN = "Tj4Wv9Lm2Xr7Zb3Nc8Hd1Qf6Ga5Pk0Ys";
const HOST = "agentgate.test";
const ZERO = "0x0000000000000000000000000000000000000000";
let anvil: ChildProcess;
let ctx: Awaited<ReturnType<typeof deployAll>>;
let app: ReturnType<typeof createApp>["app"];
let store: SqliteStore;
const merchant = privateKeyToAccount(ANVIL_KEYS[4]).address;

const call = (path: string, init?: RequestInit) => app.request(`https://${HOST}${path}`, init);
const adminCall = (path: string, init: RequestInit = {}) =>
  call(path, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", ...init.headers } });

async function balance(a: Address) {
  return (await ctx.publicClient.readContract({ address: ctx.usdc, abi: ctx.abis.usdc, functionName: "balanceOf", args: [a] })) as bigint;
}

async function makeAgent(opts: { name?: string; usdc?: bigint }) {
  const key = generatePrivateKey();
  const w = ctx.wallet(key);
  // fund gas
  await ctx.publicClient.waitForTransactionReceipt({ hash: await ctx.deployer.sendTransaction({ to: w.account.address, value: 10n ** 18n }) });
  let agentId: bigint | undefined;
  if (opts.name) {
    const h = await w.writeContract({ address: ctx.agentId, abi: ctx.abis.agentId, functionName: "claim", args: [opts.name] });
    await ctx.publicClient.waitForTransactionReceipt({ hash: h });
    agentId = (await ctx.publicClient.readContract({ address: ctx.agentId, abi: ctx.abis.agentId, functionName: "tokenOfName", args: [opts.name] })) as bigint;
  }
  if (opts.usdc) {
    await ctx.publicClient.waitForTransactionReceipt({
      hash: await ctx.deployer.writeContract({ address: ctx.usdc, abi: ctx.abis.usdc, functionName: "mint", args: [w.account.address, opts.usdc] }),
    });
  }
  const client = new AgentGateClient({
    signer: signerFromPrivateKey(key),
    ...(agentId !== undefined ? { agentId } : {}),
    policy: { maxPerRequestAtomic: 100_000n },
    fetch: ((u: any, i: any) => app.request(String(u), i)) as typeof fetch,
  });
  return { key, address: w.account.address, agentId, client };
}

beforeAll(async () => {
  ({ proc: anvil } = await startAnvil(PORT));
  ctx = await deployAll(`http://127.0.0.1:${PORT}`);
  const reviewer = privateKeyToAccount(ANVIL_KEYS[2]).address;
  store = new SqliteStore(":memory:");
  const env = parseEnv({
    RPC_URL: `http://127.0.0.1:${PORT}`,
    CHAIN_ID: "97",
    AGENT_ID_COLLECTION: ctx.agentId,
    AGENT_ID_HAS_NAMEOF: "true",
    REPUTATION_REGISTRY: ctx.reputation,
    TRUSTED_REVIEWERS: reviewer,
    TIER_REGISTRY: ctx.tierRegistry,
    PROVIDER_PRIVATE_KEY: ANVIL_KEYS[0],
    PAYMENT_ASSET: ctx.usdc,
    PAY_TO: merchant,
    RELAYER_PRIVATE_KEY: ANVIL_KEYS[1],
    GATEWAY_SECRET: "Zq7Lm2Xv9Rt4Wb8Nc3Hd6Jf1Ga5Pk0Ys",
    ADMIN_TOKEN: ADMIN,
    GATEWAY_DOMAIN: HOST,
    CORS_ORIGINS: "http://localhost:3000",
  });
  ({ app } = createApp({
    env,
    store,
    publicClient: ctx.publicClient,
    relayer: ctx.wallet(ANVIL_KEYS[1]),
    provider: ctx.wallet(ANVIL_KEYS[0]),
    onError: (e, c) => console.error("server error", c, e),
  }));
});

afterAll(async () => {
  anvil?.kill();
  await store?.close();
});

const PRICE = `https://${HOST}/v1/market/price`;

describe("AgentGate end-to-end on a real chain", () => {
  let verified: Awaited<ReturnType<typeof makeAgent>>;
  let trusted: Awaited<ReturnType<typeof makeAgent>>;
  let bot: Awaited<ReturnType<typeof makeAgent>>;

  it("anonymous bot pays the full anonymous price (50000), settled on-chain", async () => {
    bot = await makeAgent({ usdc: 5_000_000n });
    const before = await balance(merchant);
    const r = await bot.client.request(PRICE);
    expect(r.response.status).toBe(200);
    expect(r.tier).toBe("anonymous");
    expect(r.paidAtomic).toBe(50_000n);
    expect(await balance(merchant)).toBe(before + 50_000n);
    expect(r.receipt?.transaction).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("an Agent ID holder with no reputation is 'verified, unproven' and pays 10000", async () => {
    verified = await makeAgent({ name: "verified-bot", usdc: 5_000_000n });
    const before = await balance(merchant);
    const r = await verified.client.request(PRICE);
    expect(r.tier).toBe("verified");
    expect(r.paidAtomic).toBe(10_000n);
    expect(await balance(merchant)).toBe(before + 10_000n);
  });

  it("ERC-8004 reputation from a trusted reviewer lifts the agent to 'trusted' (5000)", async () => {
    trusted = await makeAgent({ name: "trusted-bot", usdc: 5_000_000n });
    const reviewer = ctx.wallet(ANVIL_KEYS[2]);
    // a spammer's perfect score must be ignored: only the trusted reviewer counts
    const spammer = ctx.wallet(ANVIL_KEYS[3]);
    await ctx.publicClient.waitForTransactionReceipt({ hash: await spammer.writeContract({ address: ctx.reputation, abi: ctx.abis.reputation, functionName: "giveFeedback", args: [trusted.agentId!, 100n, 0, "", ""] }) });
    await ctx.publicClient.waitForTransactionReceipt({ hash: await reviewer.writeContract({ address: ctx.reputation, abi: ctx.abis.reputation, functionName: "giveFeedback", args: [trusted.agentId!, 60n, 0, "", ""] }) });
    const r = await trusted.client.request(PRICE);
    expect(r.tier).toBe("trusted");
    expect(r.paidAtomic).toBe(5_000n);
  });

  it("a flagged agent drops a tier immediately, then recovers", async () => {
    const r1 = await adminCall(`/api/admin/agents/${trusted.address}/status`, { method: "PUT", body: JSON.stringify({ status: "flagged", note: "scraping" }) });
    expect(r1.status).toBe(200);
    // identity/reputation are cached; status is read live from the store
    expect((await trusted.client.request(PRICE)).tier).toBe("verified");
    await adminCall(`/api/admin/agents/${trusted.address}/status`, { method: "PUT", body: JSON.stringify({ status: "ok" }) });
    expect((await trusted.client.request(PRICE)).tier).toBe("trusted");
  });

  it("a banned agent is refused and never charged", async () => {
    const before = await balance(verified.address);
    await adminCall(`/api/admin/agents/${verified.address}/status`, { method: "PUT", body: JSON.stringify({ status: "banned" }) });
    const r = await verified.client.request(PRICE);
    expect(r.response.status).toBe(403);
    expect((await r.response.json()).error).toBe("agent_banned");
    expect(await balance(verified.address)).toBe(before);
  });

  it("insufficient funds are refused with 402 and the resource is withheld", async () => {
    const broke = await makeAgent({ name: "broke-bot" });
    const r = await broke.client.request(PRICE);
    expect(r.response.status).toBe(402);
    expect(r.receipt).toBeUndefined();
  });

  it("an authorization cannot be replayed on-chain or at the gateway", async () => {
    const agent = await makeAgent({ name: "replay-bot", usdc: 1_000_000n });
    const headers: Headers[] = [];
    const orig = (agent.client as any).doFetch;
    (agent.client as any).doFetch = (u: any, i: any) => {
      headers.push(new Headers(i?.headers));
      return orig(u, i);
    };
    await agent.client.request(PRICE);
    const paid = headers.find((h) => h.get("payment-signature"))!;
    const before = await balance(merchant);
    const replay = await call("/v1/market/price", { headers: { "payment-signature": paid.get("payment-signature")!, "agentgate-session": paid.get("agentgate-session")! } });
    expect(replay.status).toBe(402);
    expect(await balance(merchant)).toBe(before);
  });

  it("the public passport shows identity, reputation, tier and settled payments", async () => {
    const byAddr = await (await call(`/api/passport/${trusted.address}`)).json();
    expect(byAddr).toMatchObject({ hasAgentId: true, name: "trusted-bot", agentId: trusted.agentId!.toString(), status: "ok", reputation: { score: 60 }, tier: { name: "trusted" } });
    expect(byAddr.activity.paidRequests).toBeGreaterThanOrEqual(2);
    expect(byAddr.payments[0].txHash).toMatch(/^0x/);
    const byName = await (await call("/api/passport/trusted-bot.ai")).json();
    expect(byName.address).toBe(byAddr.address);
    expect((await call("/api/passport/nobody-here.ai")).status).toBe(404);
    expect((await call("/api/passport/not%20valid")).status).toBe(400);
    const banned = await (await call(`/api/passport/${verified.address}`)).json();
    expect(banned).toMatchObject({ status: "banned", tier: { name: "banned", rejected: true } });
    const unknown = await (await call(`/api/passport/${ZERO}`)).json();
    expect(unknown).toMatchObject({ hasAgentId: false, tier: { name: "anonymous" } });
  });

  it("admin API requires the bearer token", async () => {
    expect((await call("/api/admin/overview")).status).toBe(401);
    expect((await call("/api/admin/overview", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const ov = await (await adminCall("/api/admin/overview")).json();
    expect(ov.stats.paidRequests).toBeGreaterThanOrEqual(3);
    expect(BigInt(ov.stats.revenueAtomic)).toBeGreaterThan(0n);
    expect(ov.counts.banned).toBe(1);
    const agents = await (await adminCall("/api/admin/agents?q=trusted")).json();
    expect(agents.agents.map((a: any) => a.name)).toContain("trusted-bot");
    const reqs = await (await adminCall(`/api/admin/requests?address=${bot.address}`)).json();
    expect(reqs.requests.some((r: any) => r.outcome === "served" && r.paid)).toBe(true);
    expect((await adminCall("/api/admin/agents?status=nope")).status).toBe(400);
  });

  it("console tier overrides take effect immediately and are validated", async () => {
    const cur = (await (await adminCall("/api/admin/tiers")).json()).table;
    const edited = structuredClone(cur);
    edited.anonymous.reject = true;
    expect((await adminCall("/api/admin/tiers", { method: "PUT", body: JSON.stringify(edited) })).status).toBe(200);
    const anon = await call("/v1/market/price");
    expect(anon.status).toBe(403);
    edited.tiers[1].minScore = 0; // invalid: not ascending
    expect((await adminCall("/api/admin/tiers", { method: "PUT", body: JSON.stringify(edited) })).status).toBe(400);
    await adminCall("/api/admin/tiers", { method: "DELETE" });
    expect((await call("/v1/market/price")).status).toBe(402);
  });

  it("publishes tiers on-chain and the gateway follows the on-chain table and ban list", async () => {
    const pub = await adminCall("/api/admin/tiers/publish", { method: "POST" });
    expect(pub.status).toBe(200);
    const onchain = (await ctx.publicClient.readContract({ address: ctx.tierRegistry, abi: (await import("agentgate")).tierRegistryAbi, functionName: "getTiers", args: [ctx.deployer.account.address] })) as any[];
    expect(onchain.map((t) => t.name)).toEqual(["verified", "trusted", "elite"]);

    const ban = await adminCall(`/api/admin/agents/${trusted.address}/ban-onchain`, { method: "POST", body: JSON.stringify({ banned: true }) });
    expect(ban.status).toBe(200);
    const r = await trusted.client.request(PRICE);
    expect(r.response.status).toBe(403);
  });

  it("exposes public config and CORS headers for the dashboard", async () => {
    const cfg = await (await call("/api/config/public")).json();
    expect(cfg).toMatchObject({ chainId: 97, asset: ctx.usdc });
    const pre = await call("/api/passport/x", { method: "OPTIONS", headers: { origin: "http://localhost:3000", "access-control-request-method": "GET" } });
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    const bad = await call("/health", { headers: { origin: "http://evil.example" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });
});
