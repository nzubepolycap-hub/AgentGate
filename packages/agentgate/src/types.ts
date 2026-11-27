import type { Address } from "viem";

/** 0..100 trust score; `null` means "no usable reputation data" (unproven). */
export type Score = number | null;

export interface Tier {
  name: string;
  /** Minimum reputation score (0..100) to qualify. First tier must be 0. */
  minScore: number;
  /** Price per request in payment-token atomic units. 0n = free. */
  priceAtomic: bigint;
  rateLimitPerMin: number;
}

export interface AnonymousPolicy {
  /** Callers with no Agent ID. If true they are refused with 403. */
  reject: boolean;
  priceAtomic: bigint;
  rateLimitPerMin: number;
}

export interface TierTable {
  tiers: Tier[];
  anonymous: AnonymousPolicy;
  /** Number of tiers a flagged agent is dropped by (floor: first tier). */
  flagDemotion: number;
}

export type AgentStatus = "ok" | "flagged" | "banned";

export interface AgentIdentity {
  hasAgentId: boolean;
  /** Token id, when known. Required to look up ERC-8004 reputation. */
  agentId: bigint | null;
  /** Human-readable `name.ai`, when resolvable. */
  name: string | null;
}

export interface ReputationResult {
  score: Score;
  /** Number of feedback entries behind the score. */
  count: number;
  source: string;
}

export interface IdentityProvider {
  resolve(address: Address, claimedAgentId?: bigint | null): Promise<AgentIdentity>;
}

export interface ReputationProvider {
  getReputation(agentId: bigint): Promise<ReputationResult>;
}

export type Outcome =
  | "served"
  | "challenged"
  | "rejected_unverified"
  | "banned"
  | "rate_limited"
  | "payment_required"
  | "payment_failed"
  | "error";

export interface RequestLogEntry {
  ts: number;
  address: string | null;
  agentId: string | null;
  method: string;
  path: string;
  tier: string;
  outcome: Outcome;
  status: number;
  priceAtomic: bigint;
  paid: boolean;
  txHash: string | null;
  reason: string | null;
}

export interface RequestLogRow extends Omit<RequestLogEntry, "priceAtomic"> {
  id: number;
  priceAtomic: string;
}

export interface AgentRecord {
  address: string;
  agentId: string | null;
  name: string | null;
  status: AgentStatus;
  note: string | null;
  firstSeen: number;
  lastSeen: number;
  lastTier: string | null;
  lastScore: number | null;
  requestCount: number;
  paidCount: number;
  spendAtomic: string;
}

export interface AgentTouch {
  agentId: string | null;
  name: string | null;
  tier: string;
  score: Score;
}

export interface StatsResult {
  requests: number;
  uniqueAgents: number;
  paidRequests: number;
  revenueAtomic: string;
  byTier: Record<string, number>;
  byOutcome: Record<string, number>;
}

export interface TimeBucket {
  start: number;
  requests: number;
  paid: number;
  blocked: number;
}

/**
 * Persistence + shared counters. All methods are async so a Postgres/Redis implementation
 * can be dropped in for multi-instance deployments (the bundled stores are single-process).
 */
export interface Store {
  /** Returns true if `key` was newly consumed (first use inside `ttlMs`). */
  consumeNonce(key: string, ttlMs: number, now?: number): Promise<boolean>;
  releaseNonce(key: string): Promise<void>;
  /** Fixed-window counter. */
  hit(key: string, windowMs: number, now?: number): Promise<{ count: number; resetAt: number }>;

  getAgent(address: string): Promise<AgentRecord | null>;
  listAgents(opts?: { limit?: number; offset?: number; status?: AgentStatus; search?: string }): Promise<AgentRecord[]>;
  touchAgent(address: string, t: AgentTouch, now?: number): Promise<void>;
  setAgentStatus(address: string, status: AgentStatus, note?: string | null, now?: number): Promise<void>;

  logRequest(entry: RequestLogEntry): Promise<void>;
  listRequests(opts?: { address?: string; limit?: number; beforeId?: number }): Promise<RequestLogRow[]>;
  stats(sinceMs: number, now?: number): Promise<StatsResult>;
  timeseries(sinceMs: number, bucketMs: number, now?: number): Promise<TimeBucket[]>;

  getConfig(key: string): Promise<unknown | null>;
  setConfig(key: string, value: unknown): Promise<void>;

  setName(name: string, address: string): Promise<void>;
  addressOfName(name: string): Promise<string | null>;

  purgeExpired(now?: number): Promise<void>;
  close(): Promise<void>;
}
