import { randomBytes } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HEADERS,
  X402_VERSION,
  buildAuthMessage,
  decodeHeader,
  eip3009TypedData,
  encodeHeader,
  type AuthPayload,
  type Challenge,
  type Eip3009Authorization,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type SettleResponse,
} from "agentgate/protocol";

export type { Challenge, PaymentRequired, PaymentRequirements, SettleResponse };

/**
 * Anything that can sign. A viem `Account` satisfies this, and so can an adapter around a
 * hardware/agentic wallet that exposes personal_sign + EIP-712 signing.
 */
export interface AgentSigner {
  address: Address;
  signMessage(args: { message: string }): Promise<Hex>;
  signTypedData(args: any): Promise<Hex>;
}

export function signerFromPrivateKey(privateKey: Hex): AgentSigner {
  return privateKeyToAccount(privateKey) as unknown as AgentSigner;
}

/** Hard limits the agent will never exceed, regardless of what a server asks for. */
export interface PaymentPolicy {
  /** Max a single request may cost, in atomic units of the asset. Required: no default spending. */
  maxPerRequestAtomic: bigint;
  /** Rolling budget across all payments (default: unlimited, but per-request cap still applies). */
  budgetAtomic?: bigint;
  /** Budget window in ms (default 24h). */
  budgetWindowMs?: number;
  /** CAIP-2 networks to pay on, e.g. ["eip155:97"]. Default: any. */
  allowedNetworks?: string[];
  /** Token contracts to pay with. Default: any. */
  allowedAssets?: Address[];
  /** Recipients to pay. Default: any. Pin this for known providers. */
  allowedPayTo?: Address[];
  /** Set false to surface 402s instead of paying. Default true. */
  autoPay?: boolean;
}

export interface ClientOptions {
  signer: AgentSigner;
  /** Token id in the Agent ID collection (needed for reputation-based tiers). */
  agentId?: bigint | string;
  policy: PaymentPolicy;
  fetch?: typeof fetch;
  /** Only talk to these hosts (`host[:port]`). Default: any. */
  allowedHosts?: string[];
  now?: () => number;
}

export type ErrorCode =
  | "host_not_allowed"
  | "challenge_domain_mismatch"
  | "unsupported_body"
  | "budget_exceeded"
  | "price_exceeds_cap"
  | "no_acceptable_payment"
  | "payment_disabled";

export class AgentGateError extends Error {
  override name = "AgentGateError";
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AgentGateResult {
  response: Response;
  /** Present when this call involved an x402 payment that the server settled. */
  receipt?: SettleResponse;
  /** Price paid (or authorised) for this call, atomic units. */
  paidAtomic: bigint;
  tier: string | null;
}

interface Spend {
  amount: bigint;
  at: number;
  expires: number;
  confirmed: boolean;
}

const DAY = 86_400_000;

export class AgentGateClient {
  private readonly sessions = new Map<string, string>();
  private spends: Spend[] = [];
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private readonly agentId: string | undefined;

  constructor(private readonly o: ClientOptions) {
    if (o.policy.maxPerRequestAtomic < 0n) throw new Error("maxPerRequestAtomic must be >= 0");
    this.doFetch = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.agentId = o.agentId !== undefined ? o.agentId.toString() : undefined;
    if (this.agentId !== undefined && !/^[0-9]{1,78}$/.test(this.agentId)) throw new Error("agentId must be a non-negative integer");
  }

  get address(): Address {
    return getAddress(this.o.signer.address);
  }

  /** Atomic units committed (confirmed + still-valid pending authorisations) in the budget window. */
  spent(): bigint {
    const now = this.now();
    const from = now - (this.o.policy.budgetWindowMs ?? DAY);
    this.spends = this.spends.filter((s) => (s.confirmed ? s.at >= from : s.expires > now));
    return this.spends.reduce((a, s) => a + s.amount, 0n);
  }

  remainingBudget(): bigint | null {
    const b = this.o.policy.budgetAtomic;
    return b === undefined ? null : b > this.spent() ? b - this.spent() : 0n;
  }

  /** Standard `fetch` signature. Use {@link request} for receipts and tier info. */
  async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    return (await this.request(input, init)).response;
  }

  async request(input: string | URL, init: RequestInit = {}): Promise<AgentGateResult> {
    const url = new URL(input);
    if (this.o.allowedHosts && !this.o.allowedHosts.includes(url.host)) {
      throw new AgentGateError("host_not_allowed", `host ${url.host} is not in allowedHosts`);
    }
    const body = init.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array) && !(body instanceof URLSearchParams)) {
      // Handshakes replay the request; one-shot streams can't be replayed.
      throw new AgentGateError("unsupported_body", "request body must be a string, Uint8Array or URLSearchParams so it can be retried");
    }

    const origin = url.origin;
    let authed = false;
    let paidAtomic = 0n;
    let payment: Record<string, string> = {};
    let pendingSpend: Spend | null = null;
    let authHeader: string | null = null;

    for (let round = 0; round < 4; round++) {
      const headers = new Headers(init.headers);
      const session = this.sessions.get(origin);
      if (session) headers.set(HEADERS.session, session);
      for (const [k, v] of Object.entries(payment)) headers.set(k, v);
      headers.delete(HEADERS.auth);

      // The signed challenge is single-use: send it on exactly one request, then rely on the session.
      if (authHeader) {
        headers.set(HEADERS.auth, authHeader);
        authHeader = null;
      }

      const res = await this.doFetch(url, { ...init, headers });
      const issued = res.headers.get(HEADERS.session);
      if (issued) this.sessions.set(origin, issued);

      const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)) ?? undefined;
      if (pendingSpend && receipt?.success) pendingSpend.confirmed = true;

      const done = (): AgentGateResult => ({ response: res, receipt, paidAtomic: receipt?.success ? paidAtomic : 0n, tier: res.headers.get(HEADERS.tier) });

      // (1) Session rejected/expired: forget it and authenticate afresh (once).
      if (res.status === 401) {
        this.sessions.delete(origin);
        const challenge = decodeHeader<Challenge>(res.headers.get(HEADERS.challenge));
        if (!authed && challenge) {
          authHeader = await this.authenticate(challenge, url);
          authed = true;
          await res.body?.cancel();
          continue;
        }
        return done();
      }

      // (2) Not authenticated yet and the server offered a challenge: prove who we are once.
      const challenge = decodeHeader<Challenge>(res.headers.get(HEADERS.challenge));
      // Only when the request was NOT served: re-sending a served request could repeat side effects.
      if (!authed && !session && challenge && (res.status === 402 || res.status === 403 || res.status === 429)) {
        authHeader = await this.authenticate(challenge, url);
        authed = true;
        await res.body?.cancel();
        continue;
      }

      // (3) Payment required: pay within policy and retry once.
      if (res.status === 402 && Object.keys(payment).length === 0) {
        const required = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired));
        if (required && required.accepts?.length) {
          if (this.o.policy.autoPay === false) throw new AgentGateError("payment_disabled", "server requires payment and autoPay is disabled");
          const { header, spend, amount } = await this.pay(required);
          payment = header;
          pendingSpend = spend;
          paidAtomic = amount;
          await res.body?.cancel();
          continue;
        }
      }

      return done();
    }
    throw new Error("AgentGate: handshake did not converge");
  }

  // ---- internals -----------------------------------------------------------------------

  private async authenticate(c: Challenge, url: URL): Promise<string> {
    // Anti-phishing: only sign challenges issued for the host we are actually calling.
    if (c.domain !== url.host) {
      throw new AgentGateError("challenge_domain_mismatch", `challenge is for ${c.domain}, not ${url.host}`);
    }
    const message = buildAuthMessage({
      domain: c.domain,
      address: this.address,
      agentId: this.agentId ?? null,
      chainId: c.chainId,
      nonce: c.nonce,
      issuedAt: c.issuedAt,
      expiresAt: c.expiresAt,
    });
    const signature = await this.o.signer.signMessage({ message });
    const auth: AuthPayload = { address: this.address, token: c.token, signature, ...(this.agentId !== undefined ? { agentId: this.agentId } : {}) };
    return encodeHeader(auth);
  }

  private async pay(required: PaymentRequired): Promise<{ header: Record<string, string>; spend: Spend; amount: bigint }> {
    const p = this.o.policy;
    const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const acceptable = required.accepts.filter(
      (r) =>
        r.scheme === "exact" &&
        /^eip155:\d+$/.test(r.network) &&
        (r.extra?.assetTransferMethod === undefined || r.extra.assetTransferMethod === "eip3009") &&
        (!p.allowedNetworks || p.allowedNetworks.includes(r.network)) &&
        (!p.allowedAssets || p.allowedAssets.some((a) => eq(a, r.asset))) &&
        (!p.allowedPayTo || p.allowedPayTo.some((a) => eq(a, r.payTo))),
    );
    const req = acceptable[0];
    if (!req) throw new AgentGateError("no_acceptable_payment", "no payment option satisfies the configured policy");

    let amount: bigint;
    try {
      amount = BigInt(req.amount);
    } catch {
      throw new AgentGateError("no_acceptable_payment", "server sent a non-numeric amount");
    }
    if (amount > p.maxPerRequestAtomic) {
      throw new AgentGateError("price_exceeds_cap", `price ${amount} exceeds per-request cap ${p.maxPerRequestAtomic}`);
    }
    if (p.budgetAtomic !== undefined && this.spent() + amount > p.budgetAtomic) {
      throw new AgentGateError("budget_exceeded", `paying ${amount} would exceed budget ${p.budgetAtomic}`);
    }

    const nowSec = Math.floor(this.now() / 1000);
    const timeout = Math.min(Math.max(req.maxTimeoutSeconds, 5), 600);
    const authorization: Eip3009Authorization = {
      from: this.address,
      to: getAddress(req.payTo),
      value: amount.toString(),
      validAfter: String(nowSec - 600),
      validBefore: String(nowSec + timeout),
      nonce: `0x${randomBytes(32).toString("hex")}`,
    };
    const signature = await this.o.signer.signTypedData(eip3009TypedData(authorization, req));
    const payload: PaymentPayload = {
      x402Version: X402_VERSION,
      resource: required.resource,
      accepted: req,
      payload: { signature, authorization },
    };

    const spend: Spend = { amount, at: this.now(), expires: this.now() + (timeout + 5) * 1000, confirmed: false };
    this.spends.push(spend);
    return { header: { [HEADERS.paymentSignature]: encodeHeader(payload) }, spend, amount };
  }
}
