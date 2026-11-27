import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { agentGate as expressGate } from "../src/adapters/express.js";
import { agentGate as honoGate } from "../src/adapters/hono.js";
import { HEADERS, decodeHeader, type PaymentRequired, type SettleResponse } from "../src/protocol.js";
import { FREE_TABLE, authHeaders, harness, newAccount, paymentHeader } from "./helpers.js";
import { DEFAULT_TIER_TABLE } from "../src/tiers.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(app: express.Express) {
  const server = await new Promise<Server>((res) => {
    const s = app.listen(0, "127.0.0.1", () => res(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The harness pins the audience domain; adapters see a real Host, so pin it to what they'll see. */
function expressHarness(table = DEFAULT_TIER_TABLE) {
  const h = harness({ domain: undefined }, table);
  const app = express();
  app.use("/api", expressGate(h.gw));
  app.get("/api/data", (req, res) => res.json({ ok: true, tier: req.agent?.tier }));
  app.get("/api/boom", (_req, res) => res.status(500).json({ error: "boom" }));
  app.get("/api/stream", (_req, res) => {
    res.write("a");
    res.write("b");
    res.end("c");
  });
  return { h, app };
}

async function login(h: ReturnType<typeof harness>, base: string, acct = newAccount(), agentId = "1") {
  h.identity.grant(acct.address, BigInt(agentId));
  const first = await fetch(`${base}/api/data`);
  const c = decodeHeader<any>(first.headers.get(HEADERS.challenge));
  const auth = await authHeaders(acct, c, agentId);
  const second = await fetch(`${base}/api/data`, { headers: auth });
  return { acct, session: { [HEADERS.session]: second.headers.get(HEADERS.session)! } };
}

describe("express adapter", () => {
  it("serves free tiers, sets req.agent and exposes rate-limit headers", async () => {
    const { h, app } = expressHarness(FREE_TABLE);
    const base = await listen(app);
    const { session } = await login(h, base);
    const r = await fetch(`${base}/api/data`, { headers: session });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, tier: "verified" });
    expect(r.headers.get(HEADERS.tier)).toBe("verified");
    expect(r.headers.get("ratelimit-limit")).toBe("3");
    await new Promise((r) => setTimeout(r, 20)); // finish event -> async log
    const rows = await h.store.listRequests({});
    expect(rows.some((x) => x.outcome === "served" && x.status === 200)).toBe(true);
  });

  it("returns the 402 with a base64 payment-required header", async () => {
    const { app } = expressHarness();
    const base = await listen(app);
    const r = await fetch(`${base}/api/data`);
    expect(r.status).toBe(402);
    const need = decodeHeader<PaymentRequired>(r.headers.get(HEADERS.paymentRequired));
    expect(need?.accepts[0]?.amount).toBe("50000");
    expect(await r.json()).toMatchObject({ x402Version: 2, tier: "anonymous" });
  });

  it("paid flow: body preserved, settlement receipt header attached", async () => {
    const { h, app } = expressHarness();
    const base = await listen(app);
    const { acct, session } = await login(h, base);
    const need = decodeHeader<PaymentRequired>((await fetch(`${base}/api/data`, { headers: session })).headers.get(HEADERS.paymentRequired))!;
    const r = await fetch(`${base}/api/data`, { headers: { ...session, ...paymentHeader(acct.address, need.accepts[0]!) } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, tier: "verified" });
    expect(decodeHeader<SettleResponse>(r.headers.get(HEADERS.paymentResponse))?.success).toBe(true);
    expect(h.facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it("paid flow: failed settlement withholds the resource", async () => {
    const { h, app } = expressHarness();
    const base = await listen(app);
    const { acct, session } = await login(h, base);
    const need = decodeHeader<PaymentRequired>((await fetch(`${base}/api/data`, { headers: session })).headers.get(HEADERS.paymentRequired))!;
    h.facilitator.settle.mockResolvedValueOnce({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:97" });
    const r = await fetch(`${base}/api/data`, { headers: { ...session, ...paymentHeader(acct.address, need.accepts[0]!) } });
    expect(r.status).toBe(402);
    expect(await r.text()).not.toContain('"ok":true');
  });

  it("paid flow: handler errors are not charged and pass through", async () => {
    const { h, app } = expressHarness();
    const base = await listen(app);
    const { acct, session } = await login(h, base);
    const need = decodeHeader<PaymentRequired>((await fetch(`${base}/api/boom`, { headers: session })).headers.get(HEADERS.paymentRequired))!;
    const r = await fetch(`${base}/api/boom`, { headers: { ...session, ...paymentHeader(acct.address, need.accepts[0]!) } });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "boom" });
    expect(h.facilitator.settle).not.toHaveBeenCalled();
  });

  it("paid flow: multi-chunk writes are reassembled intact", async () => {
    const { h, app } = expressHarness();
    const base = await listen(app);
    const { acct, session } = await login(h, base);
    const need = decodeHeader<PaymentRequired>((await fetch(`${base}/api/stream`, { headers: session })).headers.get(HEADERS.paymentRequired))!;
    const r = await fetch(`${base}/api/stream`, { headers: { ...session, ...paymentHeader(acct.address, need.accepts[0]!) } });
    expect(await r.text()).toBe("abc");
    expect(r.headers.get(HEADERS.paymentResponse)).toBeTruthy();
  });
});

describe("hono adapter", () => {
  function honoApp(table = DEFAULT_TIER_TABLE) {
    const h = harness({}, table);
    const app = new Hono();
    app.use("/api/*", honoGate(h.gw));
    app.get("/api/data", (c) => c.json({ ok: true, tier: c.get("agent").tier }));
    app.get("/api/boom", () => {
      throw new Error("kaboom");
    });
    return { h, app };
  }
  const call = (app: Hono, headers: Record<string, string> = {}, path = "/api/data") =>
    app.request(`https://api.test${path}`, { headers });

  async function honoLogin(h: ReturnType<typeof harness>, app: Hono) {
    const acct = newAccount();
    h.identity.grant(acct.address, 1n);
    const c = decodeHeader<any>((await call(app)).headers.get(HEADERS.challenge));
    const res = await call(app, await authHeaders(acct, c, "1"));
    return { acct, session: { [HEADERS.session]: res.headers.get(HEADERS.session)! } };
  }

  it("402s anonymous callers and serves + settles authenticated payers", async () => {
    const { h, app } = honoApp();
    expect((await call(app)).status).toBe(402);
    const { acct, session } = await honoLogin(h, app);
    const need = decodeHeader<PaymentRequired>((await call(app, session)).headers.get(HEADERS.paymentRequired))!;
    const r = await call(app, { ...session, ...paymentHeader(acct.address, need.accepts[0]!) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, tier: "verified" });
    expect(decodeHeader<SettleResponse>(r.headers.get(HEADERS.paymentResponse))?.success).toBe(true);
  });

  it("does not charge for handler exceptions", async () => {
    const { h, app } = honoApp();
    const { acct, session } = await honoLogin(h, app);
    const need = decodeHeader<PaymentRequired>((await call(app, session, "/api/boom")).headers.get(HEADERS.paymentRequired))!;
    const r = await call(app, { ...session, ...paymentHeader(acct.address, need.accepts[0]!) }, "/api/boom");
    expect(r.status).toBe(500);
    expect(h.facilitator.settle).not.toHaveBeenCalled();
  });

  it("replaces the response when settlement fails", async () => {
    const { h, app } = honoApp();
    const { acct, session } = await honoLogin(h, app);
    const need = decodeHeader<PaymentRequired>((await call(app, session)).headers.get(HEADERS.paymentRequired))!;
    h.facilitator.settle.mockResolvedValueOnce({ success: false, errorReason: "nope", transaction: "", network: "eip155:97" });
    const r = await call(app, { ...session, ...paymentHeader(acct.address, need.accepts[0]!) });
    expect(r.status).toBe(402);
    expect(await r.text()).not.toContain('"ok":true');
  });
});

