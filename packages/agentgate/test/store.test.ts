import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/store/memory.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { RequestLogEntry, Store } from "../src/types.js";

const A = "0xAbCdEf0000000000000000000000000000000001";
const B = "0x0000000000000000000000000000000000000002";

const entry = (o: Partial<RequestLogEntry> = {}): RequestLogEntry => ({
  ts: 1_000_000,
  address: A,
  agentId: "1",
  method: "GET",
  path: "/x",
  tier: "verified",
  outcome: "served",
  status: 200,
  priceAtomic: 10_000n,
  paid: true,
  txHash: "0xabc",
  reason: null,
  ...o,
});

describe.each([
  ["MemoryStore", () => new MemoryStore()],
  ["SqliteStore", () => new SqliteStore(":memory:")],
])("%s", (_n, make) => {
  let s: Store;
  afterEach(async () => s?.close());

  it("consumeNonce is single-use until ttl elapses or released", async () => {
    s = make();
    expect(await s.consumeNonce("k", 1000, 0)).toBe(true);
    expect(await s.consumeNonce("k", 1000, 500)).toBe(false);
    expect(await s.consumeNonce("k", 1000, 1000)).toBe(true); // expired
    await s.releaseNonce("k");
    expect(await s.consumeNonce("k", 1000, 1001)).toBe(true);
  });

  it("hit counts within a fixed window and resets after", async () => {
    s = make();
    expect((await s.hit("r", 1000, 0)).count).toBe(1);
    expect((await s.hit("r", 1000, 10)).count).toBe(2);
    const third = await s.hit("r", 1000, 999);
    expect(third).toEqual({ count: 3, resetAt: 1000 });
    expect((await s.hit("r", 1000, 1000)).count).toBe(1);
  });

  it("tracks agents case-insensitively and keeps known fields on partial touch", async () => {
    s = make();
    await s.touchAgent(A, { agentId: "7", name: "alice", tier: "verified", score: null }, 10);
    await s.touchAgent(A.toUpperCase().replace("0X", "0x"), { agentId: null, name: null, tier: "trusted", score: 60 }, 20);
    const a = await s.getAgent(A);
    expect(a).toMatchObject({ agentId: "7", name: "alice", lastTier: "trusted", lastScore: 60, firstSeen: 10, lastSeen: 20, status: "ok" });
    expect(await s.addressOfName("Alice.ai")).toBe(A.toLowerCase());
  });

  it("status changes persist and creating status for unseen agents works", async () => {
    s = make();
    await s.setAgentStatus(B, "banned", "spam", 5);
    expect(await s.getAgent(B)).toMatchObject({ status: "banned", note: "spam" });
    await s.setAgentStatus(B, "ok", null);
    expect((await s.getAgent(B))?.status).toBe("ok");
    expect((await s.listAgents({ status: "banned" })).length).toBe(0);
  });

  it("logRequest updates counters only for served requests", async () => {
    s = make();
    await s.touchAgent(A, { agentId: "1", name: null, tier: "verified", score: null });
    await s.logRequest(entry());
    await s.logRequest(entry({ outcome: "payment_failed", status: 402, paid: false, priceAtomic: 10_000n }));
    await s.logRequest(entry({ paid: false, priceAtomic: 0n }));
    const a = await s.getAgent(A);
    expect(a).toMatchObject({ requestCount: 2, paidCount: 1, spendAtomic: "10000" });
  });

  it("listRequests filters, orders newest first and paginates", async () => {
    s = make();
    for (let i = 0; i < 5; i++) await s.logRequest(entry({ ts: 1000 + i, address: i % 2 ? B : A, path: `/p${i}` }));
    const all = await s.listRequests({ limit: 10 });
    expect(all.map((r) => r.path)).toEqual(["/p4", "/p3", "/p2", "/p1", "/p0"]);
    const onlyA = await s.listRequests({ address: A.toUpperCase().replace("0X", "0x") });
    expect(onlyA.map((r) => r.path)).toEqual(["/p4", "/p2", "/p0"]);
    const page = await s.listRequests({ beforeId: all[2]!.id, limit: 2 });
    expect(page.map((r) => r.path)).toEqual(["/p1", "/p0"]);
    expect(all[0]!.priceAtomic).toBe("10000");
  });

  it("stats aggregates served/paid/revenue and outcomes", async () => {
    s = make();
    const now = 10_000;
    await s.logRequest(entry({ ts: now - 10 }));
    await s.logRequest(entry({ ts: now - 20, tier: "elite", priceAtomic: 1_000n }));
    await s.logRequest(entry({ ts: now - 30, address: null, tier: "anonymous", outcome: "payment_required", status: 402, paid: false }));
    await s.logRequest(entry({ ts: 1, outcome: "served" })); // outside window
    const st = await s.stats(1000, now);
    expect(st).toMatchObject({ requests: 2, paidRequests: 2, revenueAtomic: "11000", uniqueAgents: 1 });
    expect(st.byTier).toEqual({ verified: 1, elite: 1 });
    expect(st.byOutcome).toEqual({ served: 2, payment_required: 1 });
  });

  it("timeseries buckets are contiguous and count categories", async () => {
    s = make();
    const now = 10_000;
    await s.logRequest(entry({ ts: 9_100 }));
    await s.logRequest(entry({ ts: 9_150, outcome: "banned", status: 403, paid: false }));
    await s.logRequest(entry({ ts: 8_100, paid: false, priceAtomic: 0n }));
    const ts = await s.timeseries(2_000, 1_000, now);
    expect(ts.map((b) => b.start)).toEqual([8000, 9000, 10000]);
    expect(ts[0]).toMatchObject({ requests: 1, paid: 0, blocked: 0 });
    expect(ts[1]).toMatchObject({ requests: 1, paid: 1, blocked: 1 });
  });

  it("config round-trips JSON and returns null when absent", async () => {
    s = make();
    expect(await s.getConfig("nope")).toBeNull();
    await s.setConfig("c", { a: [1, 2], b: "x" });
    expect(await s.getConfig("c")).toEqual({ a: [1, 2], b: "x" });
  });

  it("search treats LIKE wildcards literally and caps limits", async () => {
    s = make();
    await s.touchAgent(A, { agentId: "1", name: "alice", tier: "verified", score: null });
    await s.touchAgent(B, { agentId: "2", name: "bob", tier: "verified", score: null });
    expect((await s.listAgents({ search: "%" })).length).toBe(0);
    expect((await s.listAgents({ search: "ali" })).map((a) => a.name)).toEqual(["alice"]);
    expect((await s.listAgents({ search: "2" })).map((a) => a.name)).toEqual(["bob"]);
    expect((await s.listAgents({ limit: 99999 })).length).toBe(2);
  });

  it("purgeExpired removes stale nonces and windows", async () => {
    s = make();
    await s.consumeNonce("n", 10, 0);
    await s.hit("h", 10, 0);
    await s.purgeExpired(100);
    expect(await s.consumeNonce("n", 10, 101)).toBe(true);
    expect((await s.hit("h", 10, 101)).count).toBe(1);
  });
});
