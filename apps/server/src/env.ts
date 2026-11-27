import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x address");
const csv = (item: z.ZodTypeAny) =>
  z.string().transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)).pipe(z.array(item));
const bool = z.enum(["true", "false"]).transform((v) => v === "true");

export const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  RPC_URL: z.string().url(),
  CHAIN_ID: z.coerce.number().int().positive().default(97),

  /** Agent ID ERC-721 collection. Holding >= 1 token is the credential. */
  AGENT_ID_COLLECTION: address,
  /** Dev/test only: collection exposes `nameOf(uint256)` (MockAgentID). */
  AGENT_ID_HAS_NAMEOF: bool.default("false"),

  REPUTATION_REGISTRY: address.optional(),
  /** Reviewers whose ERC-8004 feedback counts (required by the standard for getSummary). */
  TRUSTED_REVIEWERS: csv(address).default(""),

  TIER_REGISTRY: address.optional(),
  /** The provider address whose on-chain tiers/bans we follow and publish as. */
  PROVIDER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),

  PAYMENT_ASSET: address,
  TOKEN_NAME: z.string().min(1).default("USD Coin"),
  TOKEN_VERSION: z.string().min(1).default("2"),
  /** Must equal the token's on-chain decimals; verified at startup. */
  TOKEN_DECIMALS: z.coerce.number().int().min(0).max(36).default(6),
  PAY_TO: address,
  /** Use a hosted x402 facilitator... */
  FACILITATOR_URL: z.string().url().optional(),
  /** ...or settle in-process with this relayer key (needs gas). */
  RELAYER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),

  GATEWAY_SECRET: z.string().min(32, "need >= 32 chars"),
  ADMIN_TOKEN: z.string().min(24, "need >= 24 chars"),
  GATEWAY_DOMAIN: z.string().optional(),
  DB_PATH: z.string().default("./agentgate.db"),
  CORS_ORIGINS: csv(z.string().url()).default("http://localhost:3000"),
  TRUST_PROXY: bool.default("false"),
});

export type Env = z.infer<typeof envSchema>;

const ZERO = /^0x0{40}$/i;
const PLACEHOLDER = /change-?me|demo-|example|placeholder|secret-secret|token-token|password/i;

export function parseEnv(raw: Record<string, string | undefined>, opts: { allowPlaceholders?: boolean } = {}): Env {
  // Env files commonly contain `KEY=` for unset options: treat blank as unset.
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const r = envSchema.safeParse(cleaned);
  if (!r.success) {
    // Names + reasons only: values may be secrets.
    throw new Error(`Invalid environment:\n${r.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  }
  const e = r.data;
  const problems: string[] = [];
  if (!e.FACILITATOR_URL && !e.RELAYER_PRIVATE_KEY) problems.push("set FACILITATOR_URL or RELAYER_PRIVATE_KEY");
  for (const k of ["AGENT_ID_COLLECTION", "PAYMENT_ASSET", "PAY_TO", "REPUTATION_REGISTRY", "TIER_REGISTRY"] as const) {
    if (e[k] && ZERO.test(e[k]!)) problems.push(`${k} is the zero address`);
  }
  if (!opts.allowPlaceholders) {
    if (PLACEHOLDER.test(e.GATEWAY_SECRET)) problems.push("GATEWAY_SECRET looks like a placeholder; run `pnpm --filter @agentgate/server gen-secrets`");
    if (PLACEHOLDER.test(e.ADMIN_TOKEN)) problems.push("ADMIN_TOKEN looks like a placeholder; run `pnpm --filter @agentgate/server gen-secrets`");
    if (new Set(e.GATEWAY_SECRET).size < 10) problems.push("GATEWAY_SECRET has too little entropy");
    if (new Set(e.ADMIN_TOKEN).size < 10) problems.push("ADMIN_TOKEN has too little entropy");
  }
  if (e.CHAIN_ID === 56 && e.AGENT_ID_HAS_NAMEOF) problems.push("AGENT_ID_HAS_NAMEOF is for the dev mock and must be false on BSC mainnet");
  if (e.TRUSTED_REVIEWERS.length === 0 && e.REPUTATION_REGISTRY) {
    // Not fatal: ERC-8004 requires reviewers, so without any the score is always "unproven".
    console.warn("[agentgate] REPUTATION_REGISTRY is set but TRUSTED_REVIEWERS is empty: all agents will be 'unproven'");
  }
  if (problems.length) throw new Error(`Invalid environment:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return e;
}
