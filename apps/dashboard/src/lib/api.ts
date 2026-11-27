export const API = (process.env.NEXT_PUBLIC_AGENTGATE_API ?? "http://localhost:8787").replace(/\/+$/, "");

export type AgentStatus = "ok" | "flagged" | "banned";

export interface Passport {
  address: string;
  name: string | null;
  agentId: string | null;
  hasAgentId: boolean;
  reputation: { score: number | null; feedbackCount: number; source: string } | null;
  status: AgentStatus;
  note: string | null;
  tier: { name: string; rejected?: boolean; priceAtomic?: string; rateLimitPerMin?: number; demoted?: boolean };
  activity: { firstSeen: number | null; lastSeen: number | null; requests: number; paidRequests: number; spentAtomic: string };
  payments: { ts: number; path: string; tier: string; amountAtomic: string; txHash: string }[];
  asset: { address: string; decimals: number; chainId: number };
}

export interface TierJson {
  name: string;
  minScore: number;
  priceAtomic: string;
  rateLimitPerMin: number;
}

export interface TierTableJson {
  tiers: TierJson[];
  anonymous: { reject: boolean; priceAtomic: string; rateLimitPerMin: number };
  flagDemotion: number;
}

export interface PublicConfig {
  chainId: number;
  asset: string;
  payTo: string;
  agentIdCollection: string;
  tiers: TierTableJson;
}

export interface AgentRow {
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

export interface RequestRow {
  id: number;
  ts: number;
  address: string | null;
  method: string;
  path: string;
  tier: string;
  outcome: string;
  status: number;
  priceAtomic: string;
  paid: boolean;
  txHash: string | null;
  reason: string | null;
}

export interface Overview {
  windowHours: number;
  stats: {
    requests: number;
    uniqueAgents: number;
    paidRequests: number;
    revenueAtomic: string;
    byTier: Record<string, number>;
    byOutcome: Record<string, number>;
  };
  series: { start: number; requests: number; paid: number; blocked: number }[];
  counts: { agents: number; flagged: number; banned: number };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function getJson<T>(path: string, init?: RequestInit & { token?: string }): Promise<T> {
  const { token, ...rest } = init ?? {};
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      ...rest,
      cache: "no-store",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(rest.body ? { "content-type": "application/json" } : {}),
        ...rest.headers,
      },
    });
  } catch {
    throw new ApiError(0, `Cannot reach the AgentGate server at ${API}`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string } & T;
  if (!res.ok) throw new ApiError(res.status, data.message ?? data.error ?? `HTTP ${res.status}`);
  return data;
}
