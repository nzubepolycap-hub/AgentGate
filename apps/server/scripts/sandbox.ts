/**
 * LOCAL SANDBOX ONLY (not the real server): two-minute story, fully local (anvil + in-process server):
 *   pnpm sandbox            -> runs the story, then keeps the API up for the dashboard
 *   pnpm sandbox -- --once  -> runs the story and exits
 */
import { serve } from "@hono/node-server";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SqliteStore } from "agentgate/sqlite";
import { AgentGateClient, signerFromPrivateKey } from "agentgate-client";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/env.js";
import { ANVIL_KEYS, deployAll, startAnvil } from "./chain.js";

const once = process.argv.includes("--once");
const ADMIN = "demo-admin-token-demo-admin-token";
const API_PORT = 8787;
const base = `http://localhost:${API_PORT}`;
const usd = (a: bigint) => `$${(Number(a) / 1e6).toFixed(3)}`;
const say = (s: string) => console.log(s);
const hr = (t: string) => say(`\n\x1b[1m── ${t} ${"─".repeat(Math.max(0, 60 - t.length))}\x1b[0m`);

const { proc, rpc } = await startAnvil(8545);
process.on("exit", () => proc.kill());
const ctx = await deployAll(rpc);
const merchant = privateKeyToAccount(ANVIL_KEYS[4]).address;
const reviewer = ctx.wallet(ANVIL_KEYS[2]);
const wait = (hash: `0x${string}`) => ctx.publicClient.waitForTransactionReceipt({ hash });

const env = parseEnv(
  {
  RPC_URL: rpc,
  CHAIN_ID: "97",
  AGENT_ID_COLLECTION: ctx.agentId,
  AGENT_ID_HAS_NAMEOF: "true",
  REPUTATION_REGISTRY: ctx.reputation,
  TRUSTED_REVIEWERS: reviewer.account.address,
  TIER_REGISTRY: ctx.tierRegistry,
  PROVIDER_PRIVATE_KEY: ANVIL_KEYS[0],
  PAYMENT_ASSET: ctx.usdc,
  PAY_TO: merchant,
  RELAYER_PRIVATE_KEY: ANVIL_KEYS[1],
  GATEWAY_SECRET: "demo-secret-demo-secret-demo-secret-xx",
  ADMIN_TOKEN: ADMIN,
  DB_PATH: join(tmpdir(), "agentgate-demo.db"),
  CORS_ORIGINS: "http://localhost:3000,http://127.0.0.1:3000",
  },
  { allowPlaceholders: true }, // the demo uses a public, well-known admin token on purpose
);
const store = new SqliteStore(":memory:");
const { app } = createApp({
  env,
  store,
  publicClient: ctx.publicClient,
  relayer: ctx.wallet(ANVIL_KEYS[1]),
  provider: ctx.wallet(ANVIL_KEYS[0]),
  onError: () => {},
});
const server = serve({ fetch: app.fetch, port: API_PORT });

type Demo = Awaited<ReturnType<typeof agent>>;

async function agent(name: string | null, score?: number) {
  const key = generatePrivateKey();
  const w = ctx.wallet(key);
  await wait(await ctx.deployer.sendTransaction({ to: w.account.address, value: 10n ** 18n }));
  await wait(
    await ctx.deployer.writeContract({ address: ctx.usdc, abi: ctx.abis.usdc, functionName: "mint", args: [w.account.address, 10_000_000n] }),
  );
  let agentId: bigint | undefined;
  if (name) {
    await wait(await w.writeContract({ address: ctx.agentId, abi: ctx.abis.agentId, functionName: "claim", args: [name] }));
    agentId = (await ctx.publicClient.readContract({
      address: ctx.agentId,
      abi: ctx.abis.agentId,
      functionName: "tokenOfName",
      args: [name],
    })) as bigint;
    if (score !== undefined) {
      await wait(
        await reviewer.writeContract({ address: ctx.reputation, abi: ctx.abis.reputation, functionName: "giveFeedback", args: [agentId, BigInt(score), 0, "", ""] }),
      );
    }
  }
  const client = new AgentGateClient({
    signer: signerFromPrivateKey(key),
    ...(agentId !== undefined ? { agentId } : {}),
    policy: { maxPerRequestAtomic: 100_000n },
  });
  return { name, address: w.account.address, client };
}

const call = async (a: Demo, label: string) => {
  const r = await a.client.request(`${base}/v1/market/price`);
  const body =
    r.response.status === 200 ? "200 OK" : `${r.response.status} ${((await r.response.json().catch(() => ({}))) as { error?: string }).error ?? ""}`;
  say(
    `  ${label.padEnd(10)} tier=${(r.tier ?? "-").padEnd(10)} paid=${usd(r.paidAtomic).padEnd(7)} ${body}${
      r.receipt?.transaction ? `  tx ${r.receipt.transaction.slice(0, 12)}…` : ""
    }`,
  );
};

const setStatus = (addr: string, status: string, note?: string) =>
  fetch(`${base}/api/admin/agents/${addr}/status`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({ status, note }),
  });

hr("Setup: 3 agents on a local BSC-testnet-like chain");
const bot = await agent(null);
const nova = await agent("nova");
const atlas = await agent("atlas", 92);
say(`  anonymous bot   ${bot.address}`);
say(`  nova.ai         ${nova.address}  (Agent ID, no reputation)`);
say(`  atlas.ai        ${atlas.address}  (Agent ID, reputation 92/100)`);

hr("1. Same API, three callers, three prices (x402, settled on-chain)");
await call(bot, "bot");
await call(nova, "nova.ai");
await call(atlas, "atlas.ai");

hr("2. Provider flags atlas.ai in the console -> it drops a tier");
await setStatus(atlas.address, "flagged", "scraping beyond fair use");
await call(atlas, "atlas.ai");

hr("3. Atlas restored; a sybil address is banned");
await setStatus(atlas.address, "ok");
await call(atlas, "atlas.ai");
const sybil = await agent("sybil-1");
await setStatus(sybil.address, "banned", "sybil farm");
await call(sybil, "sybil-1");

const merchantBal = (await ctx.publicClient.readContract({
  address: ctx.usdc,
  abi: ctx.abis.usdc,
  functionName: "balanceOf",
  args: [merchant],
})) as bigint;
hr("Result");
say(`  Provider revenue settled on-chain: ${usd(merchantBal)} USDC`);

if (once) {
  server.close();
  proc.kill();
  await store.close();
  process.exit(0);
}

hr("Live");
say(`  API:        ${base}   (admin token: ${ADMIN})`);
say(`  Passport:   http://localhost:3000/agent/atlas.ai`);
say(`  Console:    http://localhost:3000/console`);
say(`  Start the dashboard in another terminal:  pnpm --filter @agentgate/dashboard dev`);
say(`  Ctrl+C to stop.`);
process.on("SIGINT", () => process.exit(0));
