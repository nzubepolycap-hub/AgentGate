import { randomBytes } from "node:crypto";
import { getAddress, isAddress, verifyMessage, type Address, type PublicClient } from "viem";
import { UpstreamError } from "./chain.js";
import { TtlCache } from "./cache.js";
import { buildRequirements, type PaymentConfig } from "./payments.js";
import {
  AGENT_ID_PATTERN,
  HEADERS,
  PROTOCOL_VERSION,
  X402_VERSION,
  buildAuthMessage,
  decodeHeader,
  encodeHeader,
  type AuthPayload,
  type Challenge,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type SettleResponse,
} from "./protocol.js";
import type { TierRegistryReader } from "./registry.js";
import { resolveTier, validateTierTable, type Resolution } from "./tiers.js";
import { signToken, verifyToken } from "./tokens.js";
import type {
  AgentIdentity,
  AgentStatus,
  IdentityProvider,
  Outcome,
  ReputationProvider,
  ReputationResult,
  Store,
  TierTable,
} from "./types.js";

export interface GatewayOptions {
  /** Chain the Agent ID / payment token live on (56 = BSC, 97 = BSC testnet). */
  chainId: number;
  /** HMAC key for challenges and sessions. >= 32 bytes of entropy; keep it secret and stable. */
  secret: string | Uint8Array;
  client: PublicClient;
  identity: IdentityProvider;
  reputation?: ReputationProvider;
  store: Store;
  /** Static table, or a function (e.g. DB override > on-chain > default). Called per request. */
  tiers: TierTable | (() => Promise<TierTable>);
  /** If set, its ban list is enforced in addition to the local store. */
  tierRegistry?: TierRegistryReader;
  /** Required when any tier has a non-zero price. */
  payment?: PaymentConfig;
  /** Audience bound into challenges. Strongly recommended; defaults to the request Host. */
  domain?: string;
  challengeTtlSeconds?: number;
  sessionTtlSeconds?: number;
  identityCacheMs?: number;
  reputationCacheMs?: number;
  rateLimitWindowMs?: number;
  /** Called for unexpected failures (never with secrets). */
  onError?: (err: unknown, ctx: string) => void;
  now?: () => number;
}

export interface GatewayRequest {
  method: string;
  /** Absolute URL as the client addressed it (used for the x402 `resource` and the domain). */
  url: string;
  header(name: string): string | undefined;
  ip?: string;
}

export interface AgentContext {
  address: Address | null;
  agentId: bigint | null;
  name: string | null;
  tier: string;
  score: number | null;
  status: AgentStatus;
  priceAtomic: bigint;
  /** Becomes true after successful settlement. */
  paid: boolean;
  payer: string | null;
  txHash: string | null;
}

export type GatewayResult =
  | { type: "respond"; status: number; headers: Record<string, string>; body: unknown }
  | {
      type: "allow";
      agent: AgentContext;
      /** Headers to add to the downstream response. */
      headers: Record<string, string>;
      /**
       * MUST be called once with the downstream status. Settles payment on success (x402
       * `authorization` flow: verify -> run handler -> settle) and writes the audit log.
       * A `failed` result means settlement failed and the handler's response must be replaced.
       */
      finalize(status: number): Promise<FinalizeResult>;
    };

export type FinalizeResult =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; status: number; headers: Record<string, string>; body: unknown };

interface ChallengeClaims {
  t: "c";
  n: string;
  iat: number;
  exp: number;
  d: string;
  c: number;
}
interface SessionClaims {
  t: "s";
  a: string;
  id: string | null;
  exp: number;
  d: string;
  c: number;
}

const enc = new TextEncoder();

export class Gateway {
  private readonly secret: Uint8Array;
  private readonly identityCache: TtlCache<AgentIdentity>;
  private readonly reputationCache: TtlCache<ReputationResult>;
  private readonly codeCache = new TtlCache<boolean>(300_000);
  private readonly challengeTtl: number;
  private readonly sessionTtl: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(private readonly o: GatewayOptions) {
    const secret = typeof o.secret === "string" ? enc.encode(o.secret) : o.secret;
    if (secret.length < 32) throw new Error("AgentGate: secret must be at least 32 bytes");
    this.secret = secret;
    this.identityCache = new TtlCache(o.identityCacheMs ?? 30_000);
    this.reputationCache = new TtlCache(o.reputationCacheMs ?? 60_000);
    this.challengeTtl = o.challengeTtlSeconds ?? 120;
    this.sessionTtl = o.sessionTtlSeconds ?? 600;
    this.windowMs = o.rateLimitWindowMs ?? 60_000;
    this.now = o.now ?? Date.now;
    if (typeof o.tiers !== "function") {
      validateTierTable(o.tiers);
      const priced = o.tiers.tiers.some((t) => t.priceAtomic > 0n) || o.tiers.anonymous.priceAtomic > 0n;
      if (priced && !o.payment) throw new Error("AgentGate: priced tiers require a `payment` configuration");
    }
  }

  // ------------------------------------------------------------------------------------
  // Public helpers
  // ------------------------------------------------------------------------------------

  /** Live view used by the passport page: what would this address be treated as right now? */
  async inspect(address: Address, claimedAgentId?: bigint | null) {
    const identity = await this.resolveIdentity(address, claimedAgentId ?? null);
    const reputation = identity.agentId !== null ? await this.getReputation(identity.agentId) : null;
    const status = await this.getStatus(address);
    const table = await this.table();
    const resolution = resolveTier(table, { hasAgentId: identity.hasAgentId, status, score: reputation?.score ?? null });
    return { identity, reputation, status, resolution, table };
  }

  async currentTable(): Promise<TierTable> {
    return this.table();
  }

  // ------------------------------------------------------------------------------------
  // Request pipeline
  // ------------------------------------------------------------------------------------

  async handle(req: GatewayRequest): Promise<GatewayResult> {
    const url = new URL(req.url);
    const domain = this.o.domain ?? url.host;
    const ctx = { method: req.method.toUpperCase(), path: url.pathname };
    const ip = req.ip ?? "unknown";

    try {
      // 1. Who is calling?
      const authn = await this.authenticate(req, domain, ip);
      if (authn.type === "error") {
        await this.log(ctx, null, null, "unauthenticated", "challenged", authn.status, 0n, authn.code);
        return this.respond(authn.status, { error: authn.code, message: authn.message }, this.challengeHeaders(domain));
      }
      const caller = authn.caller; // null => anonymous

      // 2. What do we know about them?
      let identity: AgentIdentity = { hasAgentId: false, agentId: null, name: null };
      let reputation: ReputationResult | null = null;
      let status: AgentStatus = "ok";
      if (caller) {
        identity = await this.resolveIdentity(caller.address, caller.agentId);
        if (identity.agentId !== null) reputation = await this.getReputation(identity.agentId);
        status = await this.getStatus(caller.address);
      }
      const score = reputation?.score ?? null;

      // 3. Policy
      const table = await this.table();
      const resolution = resolveTier(table, { hasAgentId: identity.hasAgentId, status, score });
      const tierName = resolution.action === "reject" ? resolution.tier : resolution.tier.name;
      const address = caller?.address ?? null;
      const agentIdStr = identity.agentId?.toString() ?? null;

      if (caller) {
        await this.o.store.touchAgent(
          caller.address,
          { agentId: agentIdStr, name: identity.name, tier: tierName, score },
          this.now(),
        );
      }

      const baseHeaders: Record<string, string> = { ...(authn.issuedSession ? { [HEADERS.session]: authn.issuedSession } : {}) };
      const anonHeaders = caller ? {} : this.challengeHeaders(domain);

      if (resolution.action === "reject") {
        const banned = resolution.reason === "banned";
        const code = banned ? "agent_banned" : "agent_id_required";
        await this.log(ctx, address, agentIdStr, tierName, banned ? "banned" : "rejected_unverified", 403, 0n, code);
        return this.respond(
          403,
          {
            error: code,
            message: banned
              ? "This agent has been banned by the provider."
              : "An Agent ID is required. Authenticate with an address that holds one.",
          },
          { ...baseHeaders, ...anonHeaders },
        );
      }

      const { tier } = resolution;
      const subject = address ? address.toLowerCase() : `ip:${ip}`;

      // 4. Cheap handshake bucket first so unauthenticated/unpaid spam can't reach the RPC/facilitator.
      const hsLimit = Math.max(60, tier.rateLimitPerMin * 4);
      const hs = await this.o.store.hit(`hs:${subject}`, this.windowMs, this.now());
      if (hs.count > hsLimit) return this.limited(ctx, address, agentIdStr, tier.name, hs.resetAt, hsLimit, 0, { ...baseHeaders, ...anonHeaders });

      // 5. Payment (x402 `exact`), before consuming the metered allowance.
      let pending: PendingPayment | null = null;
      if (tier.priceAtomic > 0n) {
        const pay = this.o.payment;
        if (!pay) {
          this.o.onError?.(new Error("priced tier without payment config"), "config");
          await this.log(ctx, address, agentIdStr, tier.name, "error", 503, 0n, "payment_not_configured");
          return this.respond(503, { error: "payment_not_configured", message: "Provider payment is misconfigured." }, baseHeaders);
        }
        const requirements = buildRequirements(pay, tier.priceAtomic);
        const required = (error: string): PaymentRequired => ({
          x402Version: X402_VERSION,
          error,
          resource: { url: `${url.origin}${url.pathname}`, mimeType: "application/json" },
          accepts: [requirements],
        });
        const demand = async (error: string, outcome: Outcome, reason: string) => {
          await this.log(ctx, address, agentIdStr, tier.name, outcome, 402, tier.priceAtomic, reason);
          const body = required(error);
          return this.respond(402, { ...body, tier: tier.name }, {
            ...baseHeaders,
            ...anonHeaders,
            [HEADERS.paymentRequired]: encodeHeader(body),
            [HEADERS.tier]: tier.name,
          });
        };

        const raw = req.header(HEADERS.paymentSignature);
        if (!raw) return demand("payment-signature header is required", "payment_required", "payment_required");
        const payload = decodeHeader<PaymentPayload>(raw, 8_192);
        if (!payload?.payload?.authorization?.nonce) return demand("invalid payment payload", "payment_failed", "invalid_payload");

        const nonceKey = `pay:${String(payload.payload.authorization.from).toLowerCase()}:${String(payload.payload.authorization.nonce).toLowerCase()}`;
        const ttl = (requirements.maxTimeoutSeconds + 120) * 1000;
        if (!(await this.o.store.consumeNonce(nonceKey, ttl, this.now()))) {
          return demand("payment authorization already used", "payment_failed", "nonce_in_use");
        }
        let verified;
        try {
          verified = await pay.facilitator.verify(payload, requirements);
        } catch (err) {
          await this.o.store.releaseNonce(nonceKey);
          this.o.onError?.(err, "facilitator.verify");
          await this.log(ctx, address, agentIdStr, tier.name, "error", 503, tier.priceAtomic, "facilitator_unavailable");
          return this.respond(503, { error: "facilitator_unavailable", message: "Payment verification is temporarily unavailable." }, baseHeaders);
        }
        if (!verified.isValid) {
          await this.o.store.releaseNonce(nonceKey);
          return demand(`payment invalid: ${verified.invalidReason ?? "unknown"}`, "payment_failed", verified.invalidReason ?? "invalid_payment");
        }
        pending = { payload, requirements, nonceKey, payer: verified.payer ?? payload.payload.authorization.from };
      }

      // 6. Metered rate limit (only requests that are actually going to be served).
      const rl = await this.o.store.hit(`rl:${subject}`, this.windowMs, this.now());
      if (rl.count > tier.rateLimitPerMin) {
        if (pending) await this.o.store.releaseNonce(pending.nonceKey);
        return this.limited(ctx, address, agentIdStr, tier.name, rl.resetAt, tier.rateLimitPerMin, 0, { ...baseHeaders, ...anonHeaders });
      }

      // 7. Allow.
      const agent: AgentContext = {
        address,
        agentId: identity.agentId,
        name: identity.name,
        tier: tier.name,
        score,
        status,
        priceAtomic: tier.priceAtomic,
        paid: false,
        payer: pending?.payer ?? null,
        txHash: null,
      };
      const resetSec = Math.max(0, Math.ceil((rl.resetAt - this.now()) / 1000));
      const headers: Record<string, string> = {
        ...baseHeaders,
        ...anonHeaders,
        [HEADERS.tier]: tier.name,
        "ratelimit-limit": String(tier.rateLimitPerMin),
        "ratelimit-remaining": String(Math.max(0, tier.rateLimitPerMin - rl.count)),
        "ratelimit-reset": String(resetSec),
      };
      return this.allow(ctx, agent, headers, pending);
    } catch (err) {
      if (err instanceof UpstreamError) {
        this.o.onError?.(err, "upstream");
        await this.log(ctx, null, null, "unknown", "error", 503, 0n, "upstream_unavailable").catch(() => {});
        return this.respond(503, { error: "upstream_unavailable", message: "Identity verification is temporarily unavailable." }, { "retry-after": "5" });
      }
      this.o.onError?.(err, "handle");
      await this.log(ctx, null, null, "unknown", "error", 500, 0n, "internal_error").catch(() => {});
      return this.respond(500, { error: "internal_error", message: "Internal error." }, {});
    }
  }

  // ------------------------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------------------------

  private allow(
    ctx: LogCtx,
    agent: AgentContext,
    headers: Record<string, string>,
    pending: PendingPayment | null,
  ): GatewayResult {
    let done = false;
    return {
      type: "allow",
      agent,
      headers,
      finalize: async (status): Promise<FinalizeResult> => {
        if (done) return { ok: true, headers: {} };
        done = true;
        const idStr = agent.agentId?.toString() ?? null;

        if (!pending) {
          await this.log(ctx, agent.address, idStr, agent.tier, status >= 500 ? "error" : "served", status, 0n, null);
          return { ok: true, headers: {} };
        }
        // Handler failed: the agent must not be charged.
        if (status >= 400) {
          await this.o.store.releaseNonce(pending.nonceKey);
          await this.log(ctx, agent.address, idStr, agent.tier, "error", status, 0n, "handler_error_not_charged");
          return { ok: true, headers: {} };
        }

        let settled: SettleResponse;
        try {
          settled = await this.o.payment!.facilitator.settle(pending.payload, pending.requirements);
        } catch (err) {
          this.o.onError?.(err, "facilitator.settle");
          settled = { success: false, errorReason: "facilitator_unavailable", transaction: "", network: pending.requirements.network };
        }
        if (!settled.success) {
          await this.o.store.releaseNonce(pending.nonceKey);
          await this.log(ctx, agent.address, idStr, agent.tier, "payment_failed", 402, agent.priceAtomic, settled.errorReason ?? "settlement_failed");
          const body: PaymentRequired = {
            x402Version: X402_VERSION,
            error: `settlement failed: ${settled.errorReason ?? "unknown"}`,
            resource: { url: ctx.path },
            accepts: [pending.requirements],
          };
          return {
            ok: false,
            status: 402,
            headers: { [HEADERS.paymentResponse]: encodeHeader(settled), [HEADERS.paymentRequired]: encodeHeader(body) },
            body,
          };
        }
        // Keep the nonce consumed: the authorization is now spent on-chain.
        agent.paid = true;
        agent.txHash = settled.transaction || null;
        await this.log(ctx, agent.address, idStr, agent.tier, "served", status, agent.priceAtomic, null, true, agent.txHash);
        return { ok: true, headers: { [HEADERS.paymentResponse]: encodeHeader(settled) } };
      },
    };
  }

  private async limited(
    ctx: LogCtx,
    address: string | null,
    agentId: string | null,
    tier: string,
    resetAt: number,
    limit: number,
    remaining: number,
    extra: Record<string, string>,
  ): Promise<GatewayResult> {
    const retry = Math.max(1, Math.ceil((resetAt - this.now()) / 1000));
    await this.log(ctx, address, agentId, tier, "rate_limited", 429, 0n, "rate_limited");
    return this.respond(
      429,
      { error: "rate_limited", message: `Rate limit exceeded for tier "${tier}".`, retryAfterSeconds: retry },
      { ...extra, "retry-after": String(retry), "ratelimit-limit": String(limit), "ratelimit-remaining": String(remaining), "ratelimit-reset": String(retry) },
    );
  }

  private respond(status: number, body: unknown, headers: Record<string, string>): GatewayResult {
    return { type: "respond", status, headers, body };
  }

  private log(
    ctx: LogCtx,
    address: string | null,
    agentId: string | null,
    tier: string,
    outcome: Outcome,
    status: number,
    price: bigint,
    reason: string | null,
    paid = false,
    txHash: string | null = null,
  ) {
    return this.o.store.logRequest({
      ts: this.now(),
      address,
      agentId,
      method: ctx.method,
      path: ctx.path.slice(0, 256),
      tier,
      outcome,
      status,
      priceAtomic: price,
      paid,
      txHash,
      reason,
    });
  }

  private async table(): Promise<TierTable> {
    const t = typeof this.o.tiers === "function" ? await this.o.tiers() : this.o.tiers;
    return t;
  }

  private resolveIdentity(address: Address, claimed: bigint | null): Promise<AgentIdentity> {
    return this.identityCache.get(`${address.toLowerCase()}:${claimed ?? ""}`, () => this.o.identity.resolve(address, claimed), this.now());
  }

  private async getReputation(agentId: bigint): Promise<ReputationResult | null> {
    if (!this.o.reputation) return null;
    try {
      return await this.reputationCache.get(agentId.toString(), () => this.o.reputation!.getReputation(agentId), this.now());
    } catch (err) {
      // Least-privilege degrade: unproven holders sit in the first tier.
      this.o.onError?.(err, "reputation");
      return { score: null, count: 0, source: "unavailable" };
    }
  }

  private async getStatus(address: Address): Promise<AgentStatus> {
    const rec = await this.o.store.getAgent(address);
    if (rec?.status === "banned") return "banned";
    if (this.o.tierRegistry && (await this.o.tierRegistry.isBanned(address))) return "banned";
    return rec?.status ?? "ok";
  }

  // ---- identity handshake --------------------------------------------------------------

  private issueChallenge(domain: string): Challenge {
    const iat = Math.floor(this.now() / 1000);
    const claims: ChallengeClaims = { t: "c", n: randomBytes(16).toString("hex"), iat, exp: iat + this.challengeTtl, d: domain, c: this.o.chainId };
    return {
      version: PROTOCOL_VERSION,
      token: signToken(this.secret, claims),
      nonce: claims.n,
      domain,
      chainId: this.o.chainId,
      issuedAt: new Date(iat * 1000).toISOString(),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  }

  private challengeHeaders(domain: string): Record<string, string> {
    return { [HEADERS.challenge]: encodeHeader(this.issueChallenge(domain)) };
  }

  private async authenticate(req: GatewayRequest, domain: string, ip: string): Promise<AuthResult> {
    const nowSec = Math.floor(this.now() / 1000);
    const session = req.header(HEADERS.session);
    const authRaw = req.header(HEADERS.auth);

    if (authRaw) {
      // Bound credential-verification attempts per IP: each failure can cost an RPC call.
      const attempts = await this.o.store.hit(`auth:${ip}`, 60_000, this.now());
      if (attempts.count > 60) return { type: "error", status: 429, code: "too_many_auth_attempts", message: "Too many authentication attempts." };

      const auth = decodeHeader<AuthPayload>(authRaw);
      if (!auth || typeof auth.address !== "string" || !isAddress(auth.address, { strict: false }) || typeof auth.signature !== "string" || typeof auth.token !== "string")
        return { type: "error", status: 401, code: "invalid_auth", message: "Malformed agentgate-auth header." };
      if (auth.agentId !== undefined && (typeof auth.agentId !== "string" || !AGENT_ID_PATTERN.test(auth.agentId)))
        return { type: "error", status: 401, code: "invalid_auth", message: "Malformed agentId." };

      const claims = verifyToken<ChallengeClaims>(this.secret, auth.token);
      if (!claims || claims.t !== "c") return { type: "error", status: 401, code: "invalid_challenge", message: "Challenge token invalid." };
      if (claims.exp <= nowSec) return { type: "error", status: 401, code: "challenge_expired", message: "Challenge expired; request a new one." };
      if (claims.d !== domain || claims.c !== this.o.chainId) return { type: "error", status: 401, code: "invalid_challenge", message: "Challenge was issued for a different audience." };

      const address = getAddress(auth.address);
      const message = buildAuthMessage({
        domain: claims.d,
        address,
        agentId: auth.agentId ?? null,
        chainId: claims.c,
        nonce: claims.n,
        issuedAt: new Date(claims.iat * 1000).toISOString(),
        expiresAt: new Date(claims.exp * 1000).toISOString(),
      });
      if (!(await this.verifySignature(address, message, auth.signature)))
        return { type: "error", status: 401, code: "invalid_signature", message: "Signature does not match the claimed address." };

      // Single use: a captured auth header cannot be replayed to mint another session.
      if (!(await this.o.store.consumeNonce(`ch:${claims.n}`, this.challengeTtl * 1000 + 5_000, this.now())))
        return { type: "error", status: 401, code: "challenge_replayed", message: "Challenge already used; request a new one." };

      const agentId = auth.agentId ? BigInt(auth.agentId) : null;
      const sessClaims: SessionClaims = {
        t: "s",
        a: address,
        id: auth.agentId ?? null,
        exp: nowSec + this.sessionTtl,
        d: domain,
        c: this.o.chainId,
      };
      return { type: "ok", caller: { address, agentId }, issuedSession: signToken(this.secret, sessClaims) };
    }

    if (session) {
      const s = verifyToken<SessionClaims>(this.secret, session);
      if (!s || s.t !== "s" || s.d !== domain || s.c !== this.o.chainId)
        return { type: "error", status: 401, code: "invalid_session", message: "Session invalid." };
      if (s.exp <= nowSec) return { type: "error", status: 401, code: "session_expired", message: "Session expired; re-authenticate." };
      return { type: "ok", caller: { address: getAddress(s.a), agentId: s.id ? BigInt(s.id) : null } };
    }

    return { type: "ok", caller: null };
  }

  private async verifySignature(address: Address, message: string, signature: `0x${string}`): Promise<boolean> {
    if (!/^0x[0-9a-fA-F]{2,2000}$/.test(signature)) return false;
    // EOA fast path: pure ecrecover, no RPC.
    try {
      if (await verifyMessage({ address, message, signature })) return true;
    } catch {
      /* fall through to contract-wallet check */
    }
    // Smart-contract wallets (ERC-1271 / 6492): only worth an RPC call if the address has code.
    const hasCode = await this.codeCache
      .get(address.toLowerCase(), async () => ((await this.o.client.getCode({ address })) ?? "0x") !== "0x", this.now())
      .catch(() => false);
    if (!hasCode) return false;
    try {
      return await this.o.client.verifyMessage({ address, message, signature });
    } catch {
      return false;
    }
  }
}

interface LogCtx {
  method: string;
  path: string;
}
interface PendingPayment {
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  nonceKey: string;
  payer: string;
}
type AuthResult =
  | { type: "ok"; caller: { address: Address; agentId: bigint | null } | null; issuedSession?: string }
  | { type: "error"; status: number; code: string; message: string };

export type { Resolution };
