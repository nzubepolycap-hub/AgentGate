import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import type { Address, PublicClient } from "viem";
import { Gateway, type GatewayOptions, type GatewayRequest, type GatewayResult } from "../src/gateway.js";
import { UpstreamError } from "../src/chain.js";
import type { Facilitator } from "../src/payments.js";
import { HEADERS, buildAuthMessage, decodeHeader, encodeHeader, type Challenge, type PaymentPayload, type PaymentRequired } from "../src/protocol.js";
import { StaticReputationProvider } from "../src/reputation.js";
import { MemoryStore } from "../src/store/memory.js";
import { DEFAULT_TIER_TABLE, parseUnits } from "../src/tiers.js";
import type { AgentIdentity, IdentityProvider, TierTable } from "../src/types.js";

export const CHAIN_ID = 97;
export const ASSET = "0x00000000000000000000000000000000000000a1" as Address;
export const PAY_TO = "0x00000000000000000000000000000000000000b2" as Address;
export const HOST = "api.test";

export const newAccount = () => privateKeyToAccount(generatePrivateKey());

export class FakeIdentity implements IdentityProvider {
  holders = new Map<string, bigint | null>();
  fail = false;
  calls = 0;
  grant(addr: string, id: bigint | null = 1n) {
    this.holders.set(addr.toLowerCase(), id);
  }
  async resolve(address: Address, claimed?: bigint | null): Promise<AgentIdentity> {
    this.calls++;
    if (this.fail) throw new UpstreamError("rpc down");
    const has = this.holders.has(address.toLowerCase());
    if (!has) return { hasAgentId: false, agentId: null, name: null };
    const id = this.holders.get(address.toLowerCase())!;
    if (claimed != null && claimed !== id) return { hasAgentId: false, agentId: null, name: null };
    return { hasAgentId: true, agentId: id, name: id ? `agent${id}` : null };
  }
}

export class FakeFacilitator implements Facilitator {
  verify = vi.fn<Facilitator["verify"]>(async (p) => ({ isValid: true, payer: p.payload.authorization.from }));
  settle = vi.fn<Facilitator["settle"]>(async (_p, r) => ({ success: true, transaction: "0x" + "ab".repeat(32), network: r.network, payer: "0x1" }));
}

export interface Harness {
  gw: Gateway;
  store: MemoryStore;
  identity: FakeIdentity;
  facilitator: FakeFacilitator;
  clock: { t: number };
  errors: unknown[];
}

export function harness(over: Partial<GatewayOptions> = {}, table: TierTable = DEFAULT_TIER_TABLE, scores = new Map<bigint, number>()): Harness {
  const store = new MemoryStore();
  const identity = new FakeIdentity();
  const facilitator = new FakeFacilitator();
  const clock = { t: 1_800_000_000_000 };
  const errors: unknown[] = [];
  const client = { getCode: async () => "0x", verifyMessage: async () => false } as unknown as PublicClient;
  const gw = new Gateway({
    chainId: CHAIN_ID,
    secret: "k".repeat(40),
    client,
    identity,
    reputation: new StaticReputationProvider(scores),
    store,
    tiers: table,
    domain: HOST,
    payment: { chainId: CHAIN_ID, asset: ASSET, tokenName: "USD Coin", tokenVersion: "2", payTo: PAY_TO, facilitator },
    now: () => clock.t,
    onError: (e) => errors.push(e),
    ...over,
  });
  return { gw, store, identity, facilitator, clock, errors };
}

export function req(headers: Record<string, string> = {}, path = "/v1/data", ip = "1.1.1.1"): GatewayRequest {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method: "GET", url: `https://${HOST}${path}`, header: (n) => h[n.toLowerCase()], ip };
}

export function challengeOf(r: GatewayResult): Challenge {
  const raw = r.headers[HEADERS.challenge];
  const c = decodeHeader<Challenge>(raw);
  if (!c) throw new Error("no challenge header");
  return c;
}

export function requiredOf(r: GatewayResult): PaymentRequired {
  const c = decodeHeader<PaymentRequired>(r.headers[HEADERS.paymentRequired]);
  if (!c) throw new Error("no payment-required header");
  return c;
}

export async function authHeaders(account: ReturnType<typeof newAccount>, c: Challenge, agentId?: string) {
  const message = buildAuthMessage({
    domain: c.domain,
    address: account.address,
    agentId: agentId ?? null,
    chainId: c.chainId,
    nonce: c.nonce,
    issuedAt: c.issuedAt,
    expiresAt: c.expiresAt,
  });
  const signature = await account.signMessage({ message });
  return { [HEADERS.auth]: encodeHeader({ address: account.address, agentId, token: c.token, signature }) };
}

/** Full handshake: returns a session header for the account. */
export async function login(h: Harness, account: ReturnType<typeof newAccount>, agentId?: string) {
  const first = await h.gw.handle(req());
  const c = challengeOf(first);
  const res = await h.gw.handle(req(await authHeaders(account, c, agentId)));
  const session = res.headers[HEADERS.session];
  if (!session) throw new Error(`login failed: ${JSON.stringify(res)}`);
  return { [HEADERS.session]: session };
}

export function paymentHeader(from: Address, requirements: PaymentRequired["accepts"][number], nonce?: string) {
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: {
      signature: ("0x" + "11".repeat(65)) as `0x${string}`,
      authorization: {
        from,
        to: requirements.payTo,
        value: requirements.amount,
        validAfter: "0",
        validBefore: "99999999999",
        nonce: (nonce ?? "0x" + randomBytes(32).toString("hex")) as `0x${string}`,
      },
    },
  };
  return { [HEADERS.paymentSignature]: encodeHeader(payload) };
}

export const FREE_TABLE: TierTable = {
  tiers: [
    { name: "verified", minScore: 0, priceAtomic: 0n, rateLimitPerMin: 3 },
    { name: "trusted", minScore: 50, priceAtomic: 0n, rateLimitPerMin: 10 },
  ],
  anonymous: { reject: false, priceAtomic: 0n, rateLimitPerMin: 2 },
  flagDemotion: 1,
};

export const STRICT_TABLE: TierTable = { ...DEFAULT_TIER_TABLE, anonymous: { reject: true, priceAtomic: 0n, rateLimitPerMin: 1 } };
export { parseUnits };
