import type { AgentStatus, AnonymousPolicy, Score, Tier, TierTable } from "./types.js";

/** Parse a human decimal string ("0.01") into atomic units. Rejects excess precision. */
export function parseUnits(value: string, decimals = 6): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new Error(`invalid amount "${value}"`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`"${value}" has more than ${decimals} decimals`);
  return BigInt(m[1]! + frac.padEnd(decimals, "0"));
}

export const MAX_TIERS = 8;

/**
 * Sensible defaults, priced in USD of a token with `decimals` decimals (BSC stablecoins are
 * often 18, USDC-style tokens are 6; pricing with the wrong value misprices by orders of magnitude).
 *  - strangers pay the most and get the tightest limits (or set `reject: true`),
 *  - Agent ID holders with no reputation yet are "verified" ("verified, unproven"),
 *  - reputation lifts an agent to cheaper, faster tiers.
 */
export function defaultTierTable(decimals = 6): TierTable {
  const p = (usd: string) => parseUnits(usd, decimals);
  return {
    tiers: [
      { name: "verified", minScore: 0, priceAtomic: p("0.010"), rateLimitPerMin: 30 },
      { name: "trusted", minScore: 50, priceAtomic: p("0.005"), rateLimitPerMin: 120 },
      { name: "elite", minScore: 85, priceAtomic: p("0.001"), rateLimitPerMin: 600 },
    ],
    anonymous: { reject: false, priceAtomic: p("0.050"), rateLimitPerMin: 5 },
    flagDemotion: 1,
  };
}

export const DEFAULT_TIER_TABLE: TierTable = defaultTierTable(6);

export function validateTierTable(t: TierTable): TierTable {
  const { tiers } = t;
  if (tiers.length === 0 || tiers.length > MAX_TIERS) throw new Error(`need 1..${MAX_TIERS} tiers`);
  const names = new Set<string>();
  tiers.forEach((tier, i) => {
    if (!/^[A-Za-z0-9 _-]{1,32}$/.test(tier.name)) throw new Error(`tier ${i}: invalid name`);
    if (tier.name.toLowerCase() === "anonymous") throw new Error(`tier ${i}: "anonymous" is reserved`);
    if (names.has(tier.name)) throw new Error(`tier ${i}: duplicate name`);
    names.add(tier.name);
    if (!Number.isInteger(tier.minScore) || tier.minScore < 0 || tier.minScore > 100)
      throw new Error(`tier ${i}: minScore must be an integer 0..100`);
    if (tier.priceAtomic < 0n) throw new Error(`tier ${i}: negative price`);
    if (!Number.isInteger(tier.rateLimitPerMin) || tier.rateLimitPerMin < 1)
      throw new Error(`tier ${i}: rateLimitPerMin must be >= 1`);
    if (i === 0 && tier.minScore !== 0) throw new Error("first tier must have minScore 0");
    if (i > 0 && tier.minScore <= tiers[i - 1]!.minScore) throw new Error(`tier ${i}: minScore must be strictly ascending`);
  });
  const a = t.anonymous;
  if (a.priceAtomic < 0n) throw new Error("anonymous: negative price");
  if (!Number.isInteger(a.rateLimitPerMin) || a.rateLimitPerMin < 1) throw new Error("anonymous: rateLimitPerMin must be >= 1");
  if (!Number.isInteger(t.flagDemotion) || t.flagDemotion < 0 || t.flagDemotion > MAX_TIERS)
    throw new Error("flagDemotion out of range");
  return t;
}

export type Resolution =
  | { action: "reject"; reason: "banned" | "unverified"; tier: string }
  | { action: "serve"; tier: Pick<Tier, "name" | "priceAtomic" | "rateLimitPerMin">; tierIndex: number; demoted: boolean };

export interface ResolveInput {
  hasAgentId: boolean;
  status: AgentStatus;
  score: Score;
}

/** Pure policy function: (table, facts) -> reject | serve at a tier. No I/O. */
export function resolveTier(table: TierTable, input: ResolveInput): Resolution {
  if (input.status === "banned") return { action: "reject", reason: "banned", tier: "banned" };

  if (!input.hasAgentId) {
    const a: AnonymousPolicy = table.anonymous;
    if (a.reject) return { action: "reject", reason: "unverified", tier: "anonymous" };
    return {
      action: "serve",
      tier: { name: "anonymous", priceAtomic: a.priceAtomic, rateLimitPerMin: a.rateLimitPerMin },
      tierIndex: -1,
      demoted: false,
    };
  }

  // Unproven holders (no usable reputation) start at the first tier.
  let idx = 0;
  if (input.score !== null) {
    for (let i = 0; i < table.tiers.length; i++) if (table.tiers[i]!.minScore <= input.score) idx = i;
  }
  const demoted = input.status === "flagged" && table.flagDemotion > 0 && idx > 0;
  if (input.status === "flagged") idx = Math.max(0, idx - table.flagDemotion);
  const tier = table.tiers[idx]!;
  return { action: "serve", tier, tierIndex: idx, demoted };
}

// ---- JSON (de)serialisation: bigint <-> decimal string -------------------------------------

export interface TierTableJson {
  tiers: { name: string; minScore: number; priceAtomic: string; rateLimitPerMin: number }[];
  anonymous: { reject: boolean; priceAtomic: string; rateLimitPerMin: number };
  flagDemotion: number;
}

export function tierTableToJson(t: TierTable): TierTableJson {
  return {
    tiers: t.tiers.map((x) => ({ ...x, priceAtomic: x.priceAtomic.toString() })),
    anonymous: { ...t.anonymous, priceAtomic: t.anonymous.priceAtomic.toString() },
    flagDemotion: t.flagDemotion,
  };
}

/** Parses untrusted JSON into a validated table. Throws on any malformed field. */
export function tierTableFromJson(raw: unknown): TierTable {
  const r = raw as Partial<TierTableJson> | null;
  if (!r || !Array.isArray(r.tiers) || !r.anonymous) throw new Error("malformed tier table");
  const atomic = (v: unknown, label: string): bigint => {
    if (typeof v !== "string" || !/^\d{1,30}$/.test(v)) throw new Error(`${label}: priceAtomic must be a decimal string`);
    return BigInt(v);
  };
  const table: TierTable = {
    tiers: r.tiers.map((x, i) => ({
      name: String(x.name),
      minScore: Number(x.minScore),
      priceAtomic: atomic(x.priceAtomic, `tier ${i}`),
      rateLimitPerMin: Number(x.rateLimitPerMin),
    })),
    anonymous: {
      reject: Boolean(r.anonymous.reject),
      priceAtomic: atomic(r.anonymous.priceAtomic, "anonymous"),
      rateLimitPerMin: Number(r.anonymous.rateLimitPerMin),
    },
    flagDemotion: Number(r.flagDemotion ?? 1),
  };
  return validateTierTable(table);
}
