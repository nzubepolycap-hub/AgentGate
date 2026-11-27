import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { SqliteStore } from "agentgate/sqlite";
import { createApp } from "./app.js";
import { parseEnv } from "./env.js";
import { preflight } from "./preflight.js";

let env;
try {
  env = parseEnv(process.env);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const chain = defineChain({ id: env.CHAIN_ID, name: `chain-${env.CHAIN_ID}`, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [env.RPC_URL] } } });
const transport = http(env.RPC_URL, { timeout: 10_000, retryCount: 2 });
const publicClient = createPublicClient({ chain, transport });
const wallet = (pk?: string) => (pk ? createWalletClient({ chain, transport, account: privateKeyToAccount(pk as `0x${string}`) }) : undefined);

try {
  const problems = await preflight(env, publicClient);
  if (problems.length) {
    console.error(`Preflight failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const store = new SqliteStore(env.DB_PATH);
const relayer = wallet(env.RELAYER_PRIVATE_KEY);
const provider = wallet(env.PROVIDER_PRIVATE_KEY);
const { app } = createApp({ env, store, publicClient, ...(relayer ? { relayer } : {}), ...(provider ? { provider } : {}) });

const server = serve({ fetch: app.fetch, port: env.PORT }, (i) => console.log(`AgentGate server listening on :${i.port} (chain ${env.CHAIN_ID})`));
const purge = setInterval(() => void store.purgeExpired().catch(() => {}), 60_000);
purge.unref();

const shutdown = () => {
  clearInterval(purge);
  server.close(() => void store.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5_000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
