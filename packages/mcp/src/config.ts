import { z } from "zod";

const atomic = z.string().regex(/^\d{1,30}$/, "must be a non-negative integer (atomic units)").transform(BigInt);
const addressList = z
  .string()
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.string().regex(/^0x[0-9a-fA-F]{40}$/)));

const schema = z.object({
  AGENT_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key"),
  AGENT_ID: z.string().regex(/^\d{1,78}$/).optional(),
  /** Comma-separated `host[:port]` the agent may call. Required: an LLM must not pick targets freely. */
  AGENTGATE_ALLOWED_HOSTS: z
    .string()
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.string().min(1)).min(1, "list at least one host")),
  /** Per-request payment cap in token atomic units. Required: no implicit spending. */
  AGENTGATE_MAX_PAYMENT_ATOMIC: atomic,
  AGENTGATE_BUDGET_ATOMIC: atomic.optional(),
  AGENTGATE_BUDGET_WINDOW_HOURS: z.coerce.number().positive().max(24 * 30).default(24),
  AGENTGATE_ALLOWED_NETWORKS: z
    .string()
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
    .optional(),
  AGENTGATE_ALLOWED_PAY_TO: addressList.optional(),
  AGENTGATE_ALLOWED_ASSETS: addressList.optional(),
  /** Base URL of an AgentGate server for the passport lookup tool. */
  AGENTGATE_PASSPORT_URL: z.string().url().optional(),
  AGENTGATE_MAX_RESPONSE_BYTES: z.coerce.number().int().min(1024).max(5_000_000).default(65_536),
});

export type McpConfig = z.infer<typeof schema>;

/** Throws a readable error listing every invalid variable (never echoes values: they include a key). */
export function loadConfig(env: Record<string, string | undefined>): McpConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid agentgate-mcp configuration:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
