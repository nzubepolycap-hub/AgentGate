import type {
  AgentRecord,
  AgentStatus,
  AgentTouch,
  RequestLogEntry,
  RequestLogRow,
  StatsResult,
  Store,
  TimeBucket,
} from "../types.js";
import { BLOCKED_OUTCOMES, clampLimit, normAddr, normName } from "./util.js";

interface MemAgent extends Omit<AgentRecord, "spendAtomic"> {
  spend: bigint;
}

export interface MemoryStoreOptions {
  /** Max request rows kept (oldest dropped). Default 50_000. */
  maxRequests?: number;
}

/** Non-persistent store for tests, demos and single-process prototypes. */
export class MemoryStore implements Store {
  private nonces = new Map<string, number>();
  private rate = new Map<string, { count: number; resetAt: number }>();
  private agents = new Map<string, MemAgent>();
  private requests: (RequestLogRow & { priceBig: bigint })[] = [];
  private nextId = 1;
  private config = new Map<string, unknown>();
  private names = new Map<string, string>();
  private readonly maxRequests: number;

  constructor(opts: MemoryStoreOptions = {}) {
    this.maxRequests = opts.maxRequests ?? 50_000;
  }

  async consumeNonce(key: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const exp = this.nonces.get(key);
    if (exp !== undefined && exp > now) return false;
    this.nonces.set(key, now + ttlMs);
    return true;
  }

  async releaseNonce(key: string): Promise<void> {
    this.nonces.delete(key);
  }

  async hit(key: string, windowMs: number, now = Date.now()) {
    const cur = this.rate.get(key);
    if (!cur || cur.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + windowMs };
      this.rate.set(key, fresh);
      return { ...fresh };
    }
    cur.count++;
    return { ...cur };
  }

  private toRecord(a: MemAgent): AgentRecord {
    const { spend, ...rest } = a;
    return { ...rest, spendAtomic: spend.toString() };
  }

  async getAgent(address: string) {
    const a = this.agents.get(normAddr(address));
    return a ? this.toRecord(a) : null;
  }

  async listAgents(opts: { limit?: number; offset?: number; status?: AgentStatus; search?: string } = {}) {
    const q = opts.search?.trim().toLowerCase();
    return [...this.agents.values()]
      .filter((a) => (opts.status ? a.status === opts.status : true))
      .filter((a) => (q ? a.address.includes(q) || (a.name ?? "").includes(q) || (a.agentId ?? "") === q : true))
      .sort((x, y) => y.lastSeen - x.lastSeen)
      .slice(opts.offset ?? 0, (opts.offset ?? 0) + clampLimit(opts.limit))
      .map((a) => this.toRecord(a));
  }

  async touchAgent(address: string, t: AgentTouch, now = Date.now()) {
    const key = normAddr(address);
    const cur = this.agents.get(key);
    if (!cur) {
      this.agents.set(key, {
        address: key,
        agentId: t.agentId,
        name: t.name,
        status: "ok",
        note: null,
        firstSeen: now,
        lastSeen: now,
        lastTier: t.tier,
        lastScore: t.score,
        requestCount: 0,
        paidCount: 0,
        spend: 0n,
      });
    } else {
      cur.agentId = t.agentId ?? cur.agentId;
      cur.name = t.name ?? cur.name;
      cur.lastSeen = now;
      cur.lastTier = t.tier;
      cur.lastScore = t.score;
    }
    if (t.name) this.names.set(normName(t.name), key);
  }

  async setAgentStatus(address: string, status: AgentStatus, note: string | null = null, now = Date.now()) {
    const key = normAddr(address);
    const cur = this.agents.get(key);
    if (cur) {
      cur.status = status;
      cur.note = note;
    } else {
      this.agents.set(key, {
        address: key,
        agentId: null,
        name: null,
        status,
        note,
        firstSeen: now,
        lastSeen: now,
        lastTier: null,
        lastScore: null,
        requestCount: 0,
        paidCount: 0,
        spend: 0n,
      });
    }
  }

  async logRequest(e: RequestLogEntry) {
    const row = {
      ...e,
      address: e.address ? normAddr(e.address) : null,
      id: this.nextId++,
      priceAtomic: e.priceAtomic.toString(),
      priceBig: e.priceAtomic,
    };
    this.requests.push(row);
    if (this.requests.length > this.maxRequests) this.requests.splice(0, this.requests.length - this.maxRequests);
    const a = row.address ? this.agents.get(row.address) : undefined;
    if (a && e.outcome === "served") {
      a.requestCount++;
      if (e.paid) {
        a.paidCount++;
        a.spend += e.priceAtomic;
      }
    }
  }

  async listRequests(opts: { address?: string; limit?: number; beforeId?: number } = {}) {
    const addr = opts.address ? normAddr(opts.address) : null;
    const out: RequestLogRow[] = [];
    for (let i = this.requests.length - 1; i >= 0 && out.length < clampLimit(opts.limit); i--) {
      const r = this.requests[i]!;
      if (addr && r.address !== addr) continue;
      if (opts.beforeId !== undefined && r.id >= opts.beforeId) continue;
      const { priceBig: _p, ...row } = r;
      out.push(row);
    }
    return out;
  }

  async stats(sinceMs: number, now = Date.now()): Promise<StatsResult> {
    const from = now - sinceMs;
    const agents = new Set<string>();
    const byTier: Record<string, number> = {};
    const byOutcome: Record<string, number> = {};
    let requests = 0;
    let paidRequests = 0;
    let revenue = 0n;
    for (const r of this.requests) {
      if (r.ts < from) continue;
      byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
      if (r.address) agents.add(r.address);
      if (r.outcome !== "served") continue;
      requests++;
      byTier[r.tier] = (byTier[r.tier] ?? 0) + 1;
      if (r.paid) {
        paidRequests++;
        revenue += r.priceBig;
      }
    }
    return { requests, uniqueAgents: agents.size, paidRequests, revenueAtomic: revenue.toString(), byTier, byOutcome };
  }

  async timeseries(sinceMs: number, bucketMs: number, now = Date.now()): Promise<TimeBucket[]> {
    const from = Math.floor((now - sinceMs) / bucketMs) * bucketMs;
    const buckets = new Map<number, TimeBucket>();
    for (let s = from; s <= now; s += bucketMs) buckets.set(s, { start: s, requests: 0, paid: 0, blocked: 0 });
    for (const r of this.requests) {
      if (r.ts < from) continue;
      const b = buckets.get(Math.floor(r.ts / bucketMs) * bucketMs);
      if (!b) continue;
      if (r.outcome === "served") {
        b.requests++;
        if (r.paid) b.paid++;
      } else if (BLOCKED_OUTCOMES.has(r.outcome)) b.blocked++;
    }
    return [...buckets.values()].sort((a, b) => a.start - b.start);
  }

  async getConfig(key: string) {
    return this.config.has(key) ? structuredClone(this.config.get(key)) : null;
  }

  async setConfig(key: string, value: unknown) {
    this.config.set(key, structuredClone(value));
  }

  async setName(name: string, address: string) {
    this.names.set(normName(name), normAddr(address));
  }

  async addressOfName(name: string) {
    return this.names.get(normName(name)) ?? null;
  }

  async purgeExpired(now = Date.now()) {
    for (const [k, exp] of this.nonces) if (exp <= now) this.nonces.delete(k);
    for (const [k, v] of this.rate) if (v.resetAt <= now) this.rate.delete(k);
  }

  async close() {}
}
