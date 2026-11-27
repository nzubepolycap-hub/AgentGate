import { DatabaseSync, type StatementSync } from "node:sqlite";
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
import { clampLimit, normAddr, normName } from "./util.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  address TEXT PRIMARY KEY,
  agent_id TEXT,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','flagged','banned')),
  note TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  last_tier TEXT,
  last_score INTEGER,
  request_count INTEGER NOT NULL DEFAULT 0,
  paid_count INTEGER NOT NULL DEFAULT 0,
  spend_atomic INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS agents_last_seen ON agents(last_seen DESC);
CREATE INDEX IF NOT EXISTS agents_name ON agents(name);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  address TEXT,
  agent_id TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  tier TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status INTEGER NOT NULL,
  price_atomic INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0,
  tx_hash TEXT,
  reason TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS requests_address_id ON requests(address, id DESC);

CREATE TABLE IF NOT EXISTS nonces (key TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS names (name TEXT PRIMARY KEY, address TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS names_address ON names(address);
`;

type Row = Record<string, string | number | bigint | null | Uint8Array>;

/**
 * Persistent store on Node's built-in `node:sqlite` (no native addon to compile).
 * Single-process: all methods are synchronous under the hood, so each is atomic with respect
 * to the event loop. For multi-instance deployments implement {@link Store} on Postgres/Redis.
 */
export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  private q(sql: string, bigints = false): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      if (bigints) s.setReadBigInts(true);
      this.stmts.set(sql, s);
    }
    return s;
  }

  async consumeNonce(key: string, ttlMs: number, now = Date.now()) {
    const r = this.q(
      `INSERT INTO nonces(key, expires) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET expires = excluded.expires WHERE nonces.expires <= ?`,
    ).run(key, now + ttlMs, now);
    return Number(r.changes) === 1;
  }

  async releaseNonce(key: string) {
    this.q("DELETE FROM nonces WHERE key = ?").run(key);
  }

  async hit(key: string, windowMs: number, now = Date.now()) {
    const row = this.q(
      `INSERT INTO rate_limits(key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
    ).get(key, now + windowMs, now, now, now + windowMs) as Row;
    return { count: Number(row.count), resetAt: Number(row.reset_at) };
  }

  private toAgent(r: Row): AgentRecord {
    return {
      address: String(r.address),
      agentId: (r.agent_id as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      status: r.status as AgentStatus,
      note: (r.note as string | null) ?? null,
      firstSeen: Number(r.first_seen),
      lastSeen: Number(r.last_seen),
      lastTier: (r.last_tier as string | null) ?? null,
      lastScore: r.last_score === null ? null : Number(r.last_score),
      requestCount: Number(r.request_count),
      paidCount: Number(r.paid_count),
      spendAtomic: String(r.spend_atomic),
    };
  }

  async getAgent(address: string) {
    const r = this.q("SELECT * FROM agents WHERE address = ?", true).get(normAddr(address)) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }

  async listAgents(opts: { limit?: number; offset?: number; status?: AgentStatus; search?: string } = {}) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.status) {
      where.push("status = ?");
      args.push(opts.status);
    }
    const q = opts.search?.trim().toLowerCase();
    if (q) {
      // LIKE wildcards in user input are escaped so a search for "%" is a literal.
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(address LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\' OR agent_id = ?)");
      args.push(like, like, q);
    }
    const sql = `SELECT * FROM agents ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY last_seen DESC LIMIT ? OFFSET ?`;
    args.push(clampLimit(opts.limit), Math.max(0, Math.trunc(opts.offset ?? 0)));
    return (this.q(sql, true).all(...args) as Row[]).map((r) => this.toAgent(r));
  }

  async touchAgent(address: string, t: AgentTouch, now = Date.now()) {
    const addr = normAddr(address);
    this.q(
      `INSERT INTO agents(address, agent_id, name, first_seen, last_seen, last_tier, last_score)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         agent_id = COALESCE(excluded.agent_id, agents.agent_id),
         name = COALESCE(excluded.name, agents.name),
         last_seen = excluded.last_seen,
         last_tier = excluded.last_tier,
         last_score = excluded.last_score`,
    ).run(addr, t.agentId, t.name, now, now, t.tier, t.score);
    if (t.name) await this.setName(t.name, addr);
  }

  async setAgentStatus(address: string, status: AgentStatus, note: string | null = null, now = Date.now()) {
    this.q(
      `INSERT INTO agents(address, status, note, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET status = excluded.status, note = excluded.note`,
    ).run(normAddr(address), status, note, now, now);
  }

  async logRequest(e: RequestLogEntry) {
    const addr = e.address ? normAddr(e.address) : null;
    this.db.exec("BEGIN");
    try {
      this.q(
        `INSERT INTO requests(ts, address, agent_id, method, path, tier, outcome, status, price_atomic, paid, tx_hash, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(e.ts, addr, e.agentId, e.method, e.path, e.tier, e.outcome, e.status, e.priceAtomic, e.paid ? 1 : 0, e.txHash, e.reason);
      if (addr && e.outcome === "served") {
        this.q(
          `UPDATE agents SET request_count = request_count + 1,
             paid_count = paid_count + ?, spend_atomic = spend_atomic + ? WHERE address = ?`,
        ).run(e.paid ? 1 : 0, e.paid ? e.priceAtomic : 0n, addr);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async listRequests(opts: { address?: string; limit?: number; beforeId?: number } = {}) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.address) {
      where.push("address = ?");
      args.push(normAddr(opts.address));
    }
    if (opts.beforeId !== undefined) {
      where.push("id < ?");
      args.push(opts.beforeId);
    }
    args.push(clampLimit(opts.limit));
    const sql = `SELECT * FROM requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return (this.q(sql, true).all(...args) as Row[]).map(
      (r): RequestLogRow => ({
        id: Number(r.id),
        ts: Number(r.ts),
        address: (r.address as string | null) ?? null,
        agentId: (r.agent_id as string | null) ?? null,
        method: String(r.method),
        path: String(r.path),
        tier: String(r.tier),
        outcome: r.outcome as RequestLogRow["outcome"],
        status: Number(r.status),
        priceAtomic: String(r.price_atomic),
        paid: Number(r.paid) === 1,
        txHash: (r.tx_hash as string | null) ?? null,
        reason: (r.reason as string | null) ?? null,
      }),
    );
  }

  async stats(sinceMs: number, now = Date.now()): Promise<StatsResult> {
    const from = now - sinceMs;
    const served = this.q(
      `SELECT COUNT(*) AS n, COALESCE(SUM(paid),0) AS paid,
              COALESCE(SUM(CASE WHEN paid = 1 THEN price_atomic ELSE 0 END),0) AS revenue
       FROM requests WHERE ts >= ? AND outcome = 'served'`,
      true,
    ).get(from) as Row;
    const uniq = this.q("SELECT COUNT(DISTINCT address) AS n FROM requests WHERE ts >= ? AND address IS NOT NULL", true).get(from) as Row;
    const byTier: Record<string, number> = {};
    for (const r of this.q("SELECT tier, COUNT(*) AS n FROM requests WHERE ts >= ? AND outcome = 'served' GROUP BY tier", true).all(from) as Row[])
      byTier[String(r.tier)] = Number(r.n);
    const byOutcome: Record<string, number> = {};
    for (const r of this.q("SELECT outcome, COUNT(*) AS n FROM requests WHERE ts >= ? GROUP BY outcome", true).all(from) as Row[])
      byOutcome[String(r.outcome)] = Number(r.n);
    return {
      requests: Number(served.n),
      uniqueAgents: Number(uniq.n),
      paidRequests: Number(served.paid),
      revenueAtomic: String(served.revenue),
      byTier,
      byOutcome,
    };
  }

  async timeseries(sinceMs: number, bucketMs: number, now = Date.now()): Promise<TimeBucket[]> {
    const from = Math.floor((now - sinceMs) / bucketMs) * bucketMs;
    const rows = this.q(
      `SELECT (ts / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS start,
              SUM(outcome = 'served') AS requests,
              SUM(outcome = 'served' AND paid = 1) AS paid,
              SUM(outcome IN ('banned','rate_limited','rejected_unverified','payment_failed')) AS blocked
       FROM requests WHERE ts >= ? GROUP BY start`,
      true,
    ).all(bucketMs, bucketMs, from) as Row[];
    const byStart = new Map(rows.map((r) => [Number(r.start), r]));
    const out: TimeBucket[] = [];
    for (let s = from; s <= now; s += bucketMs) {
      const r = byStart.get(s);
      out.push({ start: s, requests: Number(r?.requests ?? 0), paid: Number(r?.paid ?? 0), blocked: Number(r?.blocked ?? 0) });
    }
    return out;
  }

  async getConfig(key: string) {
    const r = this.q("SELECT value FROM config WHERE key = ?").get(key) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as unknown) : null;
  }

  async setConfig(key: string, value: unknown) {
    this.q("INSERT INTO config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      key,
      JSON.stringify(value),
    );
  }

  async setName(name: string, address: string) {
    this.q("INSERT INTO names(name, address) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET address = excluded.address").run(
      normName(name),
      normAddr(address),
    );
  }

  async addressOfName(name: string) {
    const r = this.q("SELECT address FROM names WHERE name = ?").get(normName(name)) as { address: string } | undefined;
    return r?.address ?? null;
  }

  async purgeExpired(now = Date.now()) {
    this.q("DELETE FROM nonces WHERE expires <= ?").run(now);
    this.q("DELETE FROM rate_limits WHERE reset_at <= ?").run(now);
  }

  async close() {
    this.stmts.clear();
    this.db.close();
  }
}
