import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { getAddress, isAddress, parseAbi, type Account, type Address, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import {
  defaultTierTable,
  Erc721IdentityProvider,
  Erc8004ReputationProvider,
  Gateway,
  HttpFacilitator,
  LocalFacilitator,
  TierRegistryReader,
  tierRegistryAbi,
  tierTableFromJson,
  tierTableToJson,
  type Facilitator,
  type ReputationProvider,
  type Store,
  type TierTable,
} from "agentgate";
import { agentGate } from "agentgate/hono";
import type { Env } from "./env.js";

const nameOfAbi = parseAbi(["function nameOf(uint256 tokenId) view returns (string)"]);

export interface AppDeps {
  env: Env;
  store: Store;
  publicClient: PublicClient;
  relayer?: WalletClient<Transport, Chain, Account>;
  provider?: WalletClient<Transport, Chain, Account>;
  reputation?: ReputationProvider;
  facilitator?: Facilitator;
  now?: () => number;
  onError?: (err: unknown, ctx: string) => void;
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const safeEq = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

const statusBody = z.object({ status: z.enum(["ok", "flagged", "banned"]), note: z.string().max(280).nullish() });
const addrParam = (c: Context) => {
  const a = c.req.param("address") ?? "";
  if (!isAddress(a, { strict: false })) throw new HTTPException(400, { message: "invalid address" });
  return getAddress(a);
};
const intParam = (v: string | undefined, def: number, min: number, max: number) => {
  const n = Number(v ?? def);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def;
};

export function createApp(d: AppDeps) {
  const { env, store, publicClient } = d;

  const identity = new Erc721IdentityProvider({
    client: publicClient,
    collection: env.AGENT_ID_COLLECTION as Address,
    ...(env.AGENT_ID_HAS_NAMEOF
      ? {
          resolveName: async (id: bigint) =>
            (await publicClient.readContract({ address: env.AGENT_ID_COLLECTION as Address, abi: nameOfAbi, functionName: "nameOf", args: [id] })) || null,
        }
      : {}),
  });

  const reputation =
    d.reputation ??
    (env.REPUTATION_REGISTRY
      ? new Erc8004ReputationProvider({ client: publicClient, registry: env.REPUTATION_REGISTRY as Address, trustedReviewers: env.TRUSTED_REVIEWERS as Address[] })
      : undefined);

  const providerAddress = d.provider?.account.address;
  const registryReader =
    env.TIER_REGISTRY && providerAddress
      ? new TierRegistryReader({ client: publicClient, registry: env.TIER_REGISTRY as Address, provider: providerAddress })
      : undefined;

  const facilitator: Facilitator =
    d.facilitator ??
    (env.FACILITATOR_URL
      ? new HttpFacilitator({ url: env.FACILITATOR_URL })
      : new LocalFacilitator({ publicClient, ...(d.relayer ? { walletClient: d.relayer } : {}) }));

  // Tier precedence: console override (DB) > on-chain TierRegistry > built-in default.
  let onchain: { at: number; table: TierTable | null } = { at: 0, table: null };
  const now = d.now ?? Date.now;
  const defaults = defaultTierTable(env.TOKEN_DECIMALS);
  const tiers = async (): Promise<TierTable> => {
    const override = await store.getConfig("tiers");
    if (override) return tierTableFromJson(override);
    if (registryReader) {
      if (now() - onchain.at > 30_000) {
        onchain = { at: now(), table: await registryReader.getTierTable().catch(() => onchain.table) };
      }
      if (onchain.table) return onchain.table;
    }
    return defaults;
  };

  const gateway = new Gateway({
    chainId: env.CHAIN_ID,
    secret: env.GATEWAY_SECRET,
    client: publicClient,
    identity,
    ...(reputation ? { reputation } : {}),
    store,
    tiers,
    ...(registryReader ? { tierRegistry: registryReader } : {}),
    payment: {
      chainId: env.CHAIN_ID,
      asset: env.PAYMENT_ASSET as Address,
      tokenName: env.TOKEN_NAME,
      tokenVersion: env.TOKEN_VERSION,
      payTo: env.PAY_TO as Address,
      facilitator,
    },
    ...(env.GATEWAY_DOMAIN ? { domain: env.GATEWAY_DOMAIN } : {}),
    ...(d.now ? { now: d.now } : {}),
    onError: d.onError ?? ((e, ctx) => console.error(`[agentgate:${ctx}]`, (e as Error).message)),
  });

  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: env.CORS_ORIGINS,
      allowHeaders: ["authorization", "content-type", "agentgate-auth", "agentgate-session", "payment-signature"],
      exposeHeaders: ["agentgate-challenge", "agentgate-session", "agentgate-tier", "payment-required", "payment-response", "ratelimit-limit", "ratelimit-remaining", "retry-after"],
    }),
  );
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("x-content-type-options", "nosniff");
    c.res.headers.set("cache-control", c.res.headers.get("cache-control") ?? "no-store");
  });
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    (d.onError ?? console.error)(err, "app");
    return c.json({ error: "internal_error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));

  // Liveness: the process is up. Readiness: we can actually reach the chain and the database.
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/ready", async (c) => {
    try {
      const [block] = await Promise.all([publicClient.getBlockNumber(), store.getConfig("ready-probe")]);
      return c.json({ ok: true, block: block.toString() });
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message.split("\n")[0] }, 503);
    }
  });

  // ---- Public ---------------------------------------------------------------------------

  app.get("/api/config/public", async (c) =>
    c.json({
      chainId: env.CHAIN_ID,
      asset: env.PAYMENT_ASSET,
      payTo: env.PAY_TO,
      agentIdCollection: env.AGENT_ID_COLLECTION,
      decimals: env.TOKEN_DECIMALS,
      tiers: tierTableToJson(await gateway.currentTable()),
    }),
  );

  app.get("/api/passport/:id", async (c) => {
    const raw = c.req.param("id");
    let address: Address;
    if (isAddress(raw, { strict: false })) address = getAddress(raw);
    else if (/^[a-z0-9-]{2,32}(\.ai)?$/i.test(raw)) {
      const a = await store.addressOfName(raw);
      if (!a) return c.json({ error: "unknown_name", message: `No agent named ${raw} has been seen by this provider.` }, 404);
      address = getAddress(a);
    } else return c.json({ error: "invalid_identifier" }, 400);

    const rec = await store.getAgent(address);
    const view = await gateway.inspect(address, rec?.agentId ? BigInt(rec.agentId) : null);
    const recent = await store.listRequests({ address, limit: 50 });
    const res = view.resolution;
    return c.json({
      address,
      name: view.identity.name ?? rec?.name ?? null,
      agentId: view.identity.agentId?.toString() ?? rec?.agentId ?? null,
      hasAgentId: view.identity.hasAgentId,
      reputation: view.reputation ? { score: view.reputation.score, feedbackCount: view.reputation.count, source: view.reputation.source } : null,
      status: view.status,
      note: rec?.status && rec.status !== "ok" ? rec.note : null,
      tier: res.action === "reject" ? { name: res.tier, rejected: true } : { name: res.tier.name, priceAtomic: res.tier.priceAtomic.toString(), rateLimitPerMin: res.tier.rateLimitPerMin, demoted: res.demoted },
      activity: {
        firstSeen: rec?.firstSeen ?? null,
        lastSeen: rec?.lastSeen ?? null,
        requests: rec?.requestCount ?? 0,
        paidRequests: rec?.paidCount ?? 0,
        spentAtomic: rec?.spendAtomic ?? "0",
      },
      payments: recent.filter((r) => r.paid && r.txHash).slice(0, 10).map((r) => ({ ts: r.ts, path: r.path, tier: r.tier, amountAtomic: r.priceAtomic, txHash: r.txHash })),
      asset: { address: env.PAYMENT_ASSET, decimals: env.TOKEN_DECIMALS, chainId: env.CHAIN_ID },
    });
  });

  // ---- Demo provider API (gated by AgentGate) -------------------------------------------

  const v1 = new Hono();
  v1.use("*", agentGate(gateway, { trustProxy: env.TRUST_PROXY }));
  v1.get("/market/price", (c) => {
    const a = c.get("agent");
    return c.json({ pair: "BNB/USDT", price: (612 + Math.random() * 3).toFixed(2), asOf: new Date().toISOString(), servedTo: a.address, tier: a.tier });
  });
  v1.get("/insight", (c) => c.json({ insight: "Premium on-chain insight: agent-to-agent settlement volume is concentrated in sub-cent payments.", tier: c.get("agent").tier }));
  app.route("/v1", v1);

  // ---- Provider console (admin) ---------------------------------------------------------

  const admin = new Hono();
  admin.use("*", async (c, next) => {
    const m = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "");
    if (!m || !safeEq(m[1]!, env.ADMIN_TOKEN)) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  admin.get("/overview", async (c) => {
    const hours = intParam(c.req.query("hours"), 24, 1, 24 * 30);
    const since = hours * 3_600_000;
    const bucket = hours <= 48 ? 3_600_000 : 86_400_000;
    const [stats, series, agents] = await Promise.all([store.stats(since, now()), store.timeseries(since, bucket, now()), store.listAgents({ limit: 500 })]);
    return c.json({
      windowHours: hours,
      stats,
      series,
      counts: { agents: agents.length, flagged: agents.filter((a) => a.status === "flagged").length, banned: agents.filter((a) => a.status === "banned").length },
    });
  });

  admin.get("/agents", async (c) => {
    const status = c.req.query("status");
    if (status && !["ok", "flagged", "banned"].includes(status)) return c.json({ error: "invalid status" }, 400);
    const agents = await store.listAgents({
      limit: intParam(c.req.query("limit"), 100, 1, 500),
      offset: intParam(c.req.query("offset"), 0, 0, 1_000_000),
      ...(status ? { status: status as "ok" | "flagged" | "banned" } : {}),
      ...(c.req.query("q") ? { search: c.req.query("q")!.slice(0, 80) } : {}),
    });
    return c.json({ agents });
  });

  admin.get("/requests", async (c) => {
    const a = c.req.query("address");
    if (a && !isAddress(a, { strict: false })) return c.json({ error: "invalid address" }, 400);
    const beforeId = c.req.query("beforeId");
    return c.json({
      requests: await store.listRequests({
        limit: intParam(c.req.query("limit"), 100, 1, 500),
        ...(a ? { address: a } : {}),
        ...(beforeId ? { beforeId: intParam(beforeId, 0, 0, Number.MAX_SAFE_INTEGER) } : {}),
      }),
    });
  });

  admin.put("/agents/:address/status", async (c) => {
    const address = addrParam(c);
    const body = statusBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    await store.setAgentStatus(address, body.data.status, body.data.note ?? null, now());
    return c.json({ address, status: body.data.status });
  });

  admin.get("/tiers", async (c) => {
    const override = await store.getConfig("tiers");
    return c.json({ source: override ? "console" : onchain.table ? "onchain" : "default", table: tierTableToJson(await gateway.currentTable()) });
  });

  admin.put("/tiers", async (c) => {
    let table: TierTable;
    try {
      table = tierTableFromJson(await c.req.json());
    } catch (e) {
      return c.json({ error: "invalid_tiers", message: (e as Error).message }, 400);
    }
    await store.setConfig("tiers", tierTableToJson(table));
    return c.json({ source: "console", table: tierTableToJson(table) });
  });

  admin.delete("/tiers", async (c) => {
    await store.setConfig("tiers", null);
    return c.json({ ok: true });
  });

  admin.post("/tiers/publish", async (c) => {
    if (!env.TIER_REGISTRY || !d.provider) return c.json({ error: "not_configured", message: "TIER_REGISTRY and PROVIDER_PRIVATE_KEY are required" }, 400);
    const t = await gateway.currentTable();
    const registry = env.TIER_REGISTRY as Address;
    const w = d.provider;
    try {
      const h1 = await w.writeContract({
        address: registry,
        abi: tierRegistryAbi,
        functionName: "setTiers",
        args: [t.tiers.map((x) => ({ name: x.name, minScore: x.minScore, priceAtomic: x.priceAtomic, rateLimitPerMin: x.rateLimitPerMin }))],
      });
      await publicClient.waitForTransactionReceipt({ hash: h1 });
      const h2 = await w.writeContract({
        address: registry,
        abi: tierRegistryAbi,
        functionName: "setPolicy",
        args: [t.anonymous.priceAtomic, t.anonymous.rateLimitPerMin, t.anonymous.reject],
      });
      await publicClient.waitForTransactionReceipt({ hash: h2 });
      onchain = { at: 0, table: null };
      return c.json({ provider: w.account.address, transactions: [h1, h2] });
    } catch (e) {
      return c.json({ error: "publish_failed", message: (e as Error).message.split("\n")[0] }, 502);
    }
  });

  admin.post("/agents/:address/ban-onchain", async (c) => {
    if (!env.TIER_REGISTRY || !d.provider) return c.json({ error: "not_configured" }, 400);
    const address = addrParam(c);
    const banned = (await c.req.json().catch(() => ({})))?.banned !== false;
    try {
      const hash = await d.provider.writeContract({ address: env.TIER_REGISTRY as Address, abi: tierRegistryAbi, functionName: "setBanned", args: [address, banned] });
      await publicClient.waitForTransactionReceipt({ hash });
      return c.json({ address, banned, transaction: hash });
    } catch (e) {
      return c.json({ error: "ban_failed", message: (e as Error).message.split("\n")[0] }, 502);
    }
  });

  app.route("/api/admin", admin);

  return { app, gateway };
}
