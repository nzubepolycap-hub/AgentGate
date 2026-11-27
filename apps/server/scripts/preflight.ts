/**
 * Pre-flight checklist for the REAL server. Reads deploy/server.env (or --env <file>),
 * says exactly what is missing or wrong, and exits non-zero until the server is safe to start.
 * Never prints secrets or private keys (addresses only).
 *
 *   pnpm preflight
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, defineChain, formatEther, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseEnv } from "../src/env.js";
import { preflight } from "../src/preflight.js";

const argIdx = process.argv.indexOf("--env");
const envPath = resolve(process.cwd(), argIdx > -1 ? process.argv[argIdx + 1]! : "../../deploy/server.env");
const quiet = process.argv.includes("--quiet");

const out: string[] = [];
let failed = 0;
const ok = (m: string) => out.push(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = (m: string, fix?: string) => {
  failed++;
  out.push(`  \x1b[31m✗\x1b[0m ${m}${fix ? `\n      → ${fix}` : ""}`);
};
const done = (): never => {
  if (!quiet || failed) console.log(`\nAgentGate readiness: ${envPath}\n${out.join("\n")}\n`);
  if (failed) console.log(`\x1b[31m${failed} problem(s). The real server will not start until they are fixed.\x1b[0m\n`);
  else if (!quiet) console.log("\x1b[32mReady. The real server can start.\x1b[0m\n");
  process.exit(failed ? 1 : 0);
};

if (!existsSync(envPath)) {
  bad(`config file not found at ${envPath}`, "cp deploy/server.env.example deploy/server.env, then fill it in");
  done();
}
process.loadEnvFile(envPath);
const env = process.env;
const blank = (k: string) => !env[k] || env[k]!.trim() === "";

// 1. Required values, with a reason for each.
const REQUIRED: [string, string][] = [
  ["AGENT_ID_COLLECTION", "address of the real Agent ID ERC-721 collection on your chain"],
  ["PAYMENT_ASSET", "address of an EIP-3009 token to charge in (deploy one or paste one)"],
  ["TIER_REGISTRY", "run: forge script script/Deploy.s.sol --broadcast (see docs/DEPLOY.md step 1)"],
  ["PAY_TO", "wallet that receives revenue"],
  ["GATEWAY_SECRET", "run: pnpm --filter @agentgate/server gen-secrets"],
  ["ADMIN_TOKEN", "run: pnpm --filter @agentgate/server gen-secrets"],
];
for (const [k, why] of REQUIRED) blank(k) ? bad(`${k} is not set`, why) : ok(`${k} set`);
if (blank("FACILITATOR_URL") && blank("RELAYER_PRIVATE_KEY")) bad("no settlement path", "set FACILITATOR_URL or RELAYER_PRIVATE_KEY");
if (blank("REPUTATION_REGISTRY")) out.push("  \x1b[33m!\x1b[0m REPUTATION_REGISTRY not set: every agent will be 'verified, unproven' (no reputation tiers)");
else if (blank("TRUSTED_REVIEWERS")) out.push("  \x1b[33m!\x1b[0m TRUSTED_REVIEWERS empty: ERC-8004 requires reviewers, so reputation will stay 'unproven'");

if (failed) done();

// 2. Strict validation (placeholders, entropy, zero addresses, mock-on-mainnet).
let cfg;
try {
  cfg = parseEnv(env);
  ok("configuration is valid");
} catch (e) {
  for (const line of (e as Error).message.split("\n").slice(1)) bad(line.replace(/^\s*-\s*/, ""));
  done();
}

// 3. The live chain.
const chain = defineChain({ id: cfg!.CHAIN_ID, name: `chain-${cfg!.CHAIN_ID}`, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg!.RPC_URL] } } });
const client = createPublicClient({ chain, transport: http(cfg!.RPC_URL, { timeout: 10_000 }) });
try {
  const problems = await preflight(cfg!, client);
  if (problems.length) problems.forEach((p) => bad(p));
  else ok(`chain ${cfg!.CHAIN_ID} reachable; contracts and token decimals verified`);
} catch (e) {
  bad((e as Error).message);
  done();
}

// 4. Gas balances for the wallets that sign transactions.
const MIN = 10n ** 16n; // 0.01 BNB
for (const [label, key] of [["RELAYER", "RELAYER_PRIVATE_KEY"], ["PROVIDER", "PROVIDER_PRIVATE_KEY"]] as const) {
  if (blank(key)) continue;
  const addr = privateKeyToAccount(env[key] as `0x${string}`).address;
  const bal = await client.getBalance({ address: addr }).catch(() => null);
  if (bal === null) bad(`could not read ${label} balance`);
  else if (bal < MIN) bad(`${label} ${addr} has ${formatEther(bal)} BNB (needs >= 0.01 for gas)`, "fund it from a faucet (docs/DEPLOY.md)");
  else ok(`${label} ${addr} funded (${formatEther(bal)} BNB)`);
}

done();
