import { describe, expect, it } from "vitest";
import { HEADERS, decodeHeader, encodeHeader, type SettleResponse } from "../src/protocol.js";
import { Gateway } from "../src/gateway.js";
import {
  FREE_TABLE,
  STRICT_TABLE,
  authHeaders,
  challengeOf,
  harness,
  login,
  newAccount,
  paymentHeader,
  req,
  requiredOf,
} from "./helpers.js";
import { DEFAULT_TIER_TABLE } from "../src/tiers.js";

describe("construction", () => {
  it("rejects short secrets and priced tables without payment config", () => {
    const h = harness();
    const base = { chainId: 97, client: {} as any, identity: h.identity, store: h.store };
    expect(() => new Gateway({ ...base, secret: "short", tiers: FREE_TABLE })).toThrow(/32 bytes/);
    expect(() => new Gateway({ ...base, secret: "k".repeat(32), tiers: DEFAULT_TIER_TABLE })).toThrow(/payment/);
    expect(() => new Gateway({ ...base, secret: "k".repeat(32), tiers: FREE_TABLE })).not.toThrow();
  });
});

describe("anonymous callers", () => {
  it("are priced at the anonymous tier with a challenge offered", async () => {
    const h = harness();
    const r = await h.gw.handle(req());
    expect(r.type).toBe("respond");
    if (r.type !== "respond") return;
    expect(r.status).toBe(402);
    expect(requiredOf(r).accepts[0]).toMatchObject({ amount: "50000", scheme: "exact", network: "eip155:97" });
    expect(challengeOf(r).domain).toBe("api.test");
  });

  it("are rejected with 403 when the provider requires an Agent ID", async () => {
    const h = harness({}, STRICT_TABLE);
    const r = await h.gw.handle(req());
    expect(r).toMatchObject({ type: "respond", status: 403, body: { error: "agent_id_required" } });
    expect(challengeOf(r)).toBeTruthy();
  });

  it("are rate limited per IP, not globally", async () => {
    const h = harness({}, FREE_TABLE);
    const ok = async (ip: string) => (await h.gw.handle(req({}, "/v1/data", ip))).type;
    expect(await ok("9.9.9.9")).toBe("allow");
    expect(await ok("9.9.9.9")).toBe("allow");
    expect(await ok("9.9.9.9")).toBe("respond"); // limit 2
    expect(await ok("8.8.8.8")).toBe("allow");
  });
});

describe("identity handshake", () => {
  it("authenticates an Agent ID holder and issues a session", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    h.identity.grant(acct.address, 5n);
    const session = await login(h, acct, "5");
    const r = await h.gw.handle(req(session));
    expect(r.type).toBe("allow");
    if (r.type !== "allow") return;
    expect(r.agent).toMatchObject({ address: acct.address, agentId: 5n, tier: "verified", name: "agent5" });
    expect(r.headers[HEADERS.tier]).toBe("verified");
    await r.finalize(200);
    const rec = await h.store.getAgent(acct.address);
    expect(rec).toMatchObject({ agentId: "5", lastTier: "verified", requestCount: 1 });
  });

  it("treats a signer without an Agent ID as anonymous", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    const r = await h.gw.handle(req(await login(h, acct)));
    expect(r.type === "allow" && r.agent.tier).toBe("anonymous");
  });

  it("rejects a forged signature", async () => {
    const h = harness();
    const victim = newAccount();
    const attacker = newAccount();
    h.identity.grant(victim.address, 1n);
    const c = challengeOf(await h.gw.handle(req()));
    const forged = await authHeaders(attacker, c, "1");
    // attacker claims to be the victim
    const payload = decodeHeader<any>(forged[HEADERS.auth]);
    payload.address = victim.address;
    const r = await h.gw.handle(req({ [HEADERS.auth]: encodeHeader(payload) }));
    expect(r).toMatchObject({ status: 401, body: { error: "invalid_signature" } });
    expect(challengeOf(r)).toBeTruthy();
  });

  it("rejects a tampered challenge token", async () => {
    const h = harness();
    const acct = newAccount();
    const c = challengeOf(await h.gw.handle(req()));
    const hdr = await authHeaders(acct, { ...c, token: c.token.slice(0, -2) + "xx" });
    expect(await h.gw.handle(req(hdr))).toMatchObject({ status: 401, body: { error: "invalid_challenge" } });
  });

  it("rejects an expired challenge", async () => {
    const h = harness();
    const acct = newAccount();
    const c = challengeOf(await h.gw.handle(req()));
    const hdr = await authHeaders(acct, c);
    h.clock.t += 121_000;
    expect(await h.gw.handle(req(hdr))).toMatchObject({ status: 401, body: { error: "challenge_expired" } });
  });

  it("rejects a replayed auth header (single-use challenge)", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    const c = challengeOf(await h.gw.handle(req()));
    const hdr = await authHeaders(acct, c);
    expect((await h.gw.handle(req(hdr))).type).toBe("allow");
    expect(await h.gw.handle(req(hdr))).toMatchObject({ status: 401, body: { error: "challenge_replayed" } });
  });

  it("rejects a challenge minted for another domain", async () => {
    const h = harness();
    const other = harness({ domain: "other.test" });
    const acct = newAccount();
    const c = challengeOf(await other.gw.handle({ ...req(), url: "https://other.test/x" }));
    expect(await h.gw.handle(req(await authHeaders(acct, c)))).toMatchObject({ status: 401 });
  });

  it("rejects malformed headers without throwing", async () => {
    const h = harness();
    for (const bad of ["%%%", encodeHeader({ address: "nope" }), encodeHeader({ address: newAccount().address, token: 1, signature: "0x" })]) {
      expect(await h.gw.handle(req({ [HEADERS.auth]: bad }))).toMatchObject({ status: 401 });
    }
    expect(await h.gw.handle(req({ [HEADERS.session]: "junk.junk" }))).toMatchObject({ status: 401, body: { error: "invalid_session" } });
  });

  it("session expires and demands re-authentication", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    const session = await login(h, acct);
    h.clock.t += 601_000;
    expect(await h.gw.handle(req(session))).toMatchObject({ status: 401, body: { error: "session_expired" } });
  });

  it("a wrong claimed agentId does not grant identity", async () => {
    const h = harness({}, STRICT_TABLE);
    const acct = newAccount();
    h.identity.grant(acct.address, 5n);
    const session = await login(h, acct, "6"); // owns 5, claims 6
    expect(await h.gw.handle(req(session))).toMatchObject({ status: 403, body: { error: "agent_id_required" } });
  });

  it("fails closed (503) when identity lookup is down", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    const session = await login(h, acct);
    h.identity.fail = true;
    h.clock.t += 60_000; // expire the cache
    expect(await h.gw.handle(req(session))).toMatchObject({ status: 503, body: { error: "upstream_unavailable" } });
  });
});

describe("tiers, flags and bans", () => {
  it("reputation selects the tier and flagging drops one", async () => {
    const h = harness({}, FREE_TABLE, new Map([[7n, 80]]));
    const acct = newAccount();
    h.identity.grant(acct.address, 7n);
    const session = await login(h, acct, "7");
    const tier = async () => {
      const r = await h.gw.handle(req(session));
      return r.type === "allow" ? r.agent.tier : `${r.status}`;
    };
    expect(await tier()).toBe("trusted");
    await h.store.setAgentStatus(acct.address, "flagged", "suspicious");
    expect(await tier()).toBe("verified");
    await h.store.setAgentStatus(acct.address, "banned", "abuse");
    expect(await tier()).toBe("403");
    await h.store.setAgentStatus(acct.address, "ok");
    expect(await tier()).toBe("trusted");
  });

  it("agents without reputation data are 'verified, unproven'", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    h.identity.grant(acct.address, 9n);
    const r = await h.gw.handle(req(await login(h, acct, "9")));
    expect(r.type === "allow" && r.agent.score).toBeNull();
    expect(r.type === "allow" && r.agent.tier).toBe("verified");
  });

  it("enforces the on-chain ban list and fails closed if it cannot be read", async () => {
    let banned = false;
    let down = false;
    const registry = { isBanned: async () => { if (down) throw new (await import("../src/chain.js")).UpstreamError("x"); return banned; } } as any;
    const h = harness({ tierRegistry: registry }, FREE_TABLE);
    const acct = newAccount();
    h.identity.grant(acct.address, 1n);
    const session = await login(h, acct, "1");
    expect((await h.gw.handle(req(session))).type).toBe("allow");
    banned = true;
    expect(await h.gw.handle(req(session))).toMatchObject({ status: 403, body: { error: "agent_banned" } });
    down = true;
    expect(await h.gw.handle(req(session))).toMatchObject({ status: 503 });
  });

  it("enforces per-tier rate limits with Retry-After", async () => {
    const h = harness({}, FREE_TABLE);
    const acct = newAccount();
    h.identity.grant(acct.address, 1n);
    const session = await login(h, acct, "1");
    // `login` already spent one of the 3 allowed requests (the authenticated retry).
    for (let i = 0; i < 2; i++) expect((await h.gw.handle(req(session))).type).toBe("allow");
    const r = await h.gw.handle(req(session));
    expect(r).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    h.clock.t += 61_000;
    expect((await h.gw.handle(req(session))).type).toBe("allow");
  });
});

describe("x402 payments", () => {
  async function paidAgent() {
    const h = harness();
    const acct = newAccount();
    h.identity.grant(acct.address, 1n);
    const session = await login(h, acct, "1");
    return { h, acct, session };
  }

  it("charges the agent's tier price, not the anonymous price", async () => {
    const { h, session } = await paidAgent();
    const r = await h.gw.handle(req(session));
    expect(r.type).toBe("respond");
    expect(requiredOf(r).accepts[0]!.amount).toBe("10000"); // verified tier 0.010
    expect(r.headers[HEADERS.tier]).toBe("verified");
  });

  it("verifies, serves and settles once the handler succeeds", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const r = await h.gw.handle(req({ ...session, ...paymentHeader(acct.address, need) }));
    expect(r.type).toBe("allow");
    if (r.type !== "allow") return;
    expect(h.facilitator.settle).not.toHaveBeenCalled(); // not before the handler runs
    const fin = await r.finalize(200);
    expect(fin.ok).toBe(true);
    expect(h.facilitator.settle).toHaveBeenCalledTimes(1);
    const receipt = decodeHeader<SettleResponse>(fin.ok ? fin.headers[HEADERS.paymentResponse] : undefined);
    expect(receipt?.success).toBe(true);
    expect(r.agent).toMatchObject({ paid: true });
    const rec = await h.store.getAgent(acct.address);
    expect(rec).toMatchObject({ paidCount: 1, spendAtomic: "10000" });
  });

  it("does not charge when the handler fails, and frees the nonce", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const hdr = paymentHeader(acct.address, need);
    const r = await h.gw.handle(req({ ...session, ...hdr }));
    if (r.type !== "allow") throw new Error("expected allow");
    expect(await r.finalize(500)).toMatchObject({ ok: true });
    expect(h.facilitator.settle).not.toHaveBeenCalled();
    // same authorization can be retried
    expect((await h.gw.handle(req({ ...session, ...hdr }))).type).toBe("allow");
  });

  it("refuses to reuse a payment authorization (replay)", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const hdr = paymentHeader(acct.address, need);
    const first = await h.gw.handle(req({ ...session, ...hdr }));
    if (first.type !== "allow") throw new Error("expected allow");
    await first.finalize(200);
    const again = await h.gw.handle(req({ ...session, ...hdr }));
    expect(again).toMatchObject({ type: "respond", status: 402 });
    expect(h.facilitator.verify).toHaveBeenCalledTimes(1);
  });

  it("answers 402 when the facilitator says the payment is invalid", async () => {
    const { h, acct, session } = await paidAgent();
    h.facilitator.verify.mockResolvedValueOnce({ isValid: false, invalidReason: "insufficient_funds" });
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const r = await h.gw.handle(req({ ...session, ...paymentHeader(acct.address, need) }));
    expect(r).toMatchObject({ type: "respond", status: 402 });
    expect((r as any).body.error).toContain("insufficient_funds");
  });

  it("returns 503 (and frees the nonce) when the facilitator is unreachable", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const hdr = paymentHeader(acct.address, need);
    h.facilitator.verify.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect(await h.gw.handle(req({ ...session, ...hdr }))).toMatchObject({ status: 503, body: { error: "facilitator_unavailable" } });
    expect((await h.gw.handle(req({ ...session, ...hdr }))).type).toBe("allow");
  });

  it("replaces the response with 402 when settlement fails", async () => {
    const { h, acct, session } = await paidAgent();
    h.facilitator.settle.mockResolvedValueOnce({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:97" });
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const r = await h.gw.handle(req({ ...session, ...paymentHeader(acct.address, need) }));
    if (r.type !== "allow") throw new Error("expected allow");
    const fin = await r.finalize(200);
    expect(fin).toMatchObject({ ok: false, status: 402 });
    const rec = await h.store.getAgent(acct.address);
    expect(rec?.paidCount).toBe(0);
  });

  it("rejects malformed payment headers without hitting the facilitator", async () => {
    const { h, session } = await paidAgent();
    const r = await h.gw.handle(req({ ...session, [HEADERS.paymentSignature]: "%%%" }));
    expect(r).toMatchObject({ status: 402 });
    expect(h.facilitator.verify).not.toHaveBeenCalled();
  });

  it("does not spend rate-limit allowance on unpaid handshakes", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    for (let i = 0; i < 5; i++) await h.gw.handle(req(session)); // 402s
    const r = await h.gw.handle(req({ ...session, ...paymentHeader(acct.address, need) }));
    expect(r.type).toBe("allow");
  });

  it("logs every outcome for the dashboard", async () => {
    const { h, acct, session } = await paidAgent();
    const need = requiredOf(await h.gw.handle(req(session))).accepts[0]!;
    const r = await h.gw.handle(req({ ...session, ...paymentHeader(acct.address, need) }));
    if (r.type === "allow") await r.finalize(200);
    const rows = await h.store.listRequests({ address: acct.address });
    // newest first: served, our explicit 402, and the 402 returned to the login retry
    expect(rows.map((x) => x.outcome)).toEqual(["served", "payment_required", "payment_required"]);
    expect(rows[0]).toMatchObject({ paid: true, priceAtomic: "10000" });
    expect(rows[0]!.txHash).toMatch(/^0x/);
  });
});
