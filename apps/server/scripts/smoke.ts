/**
 * Post-deploy smoke test: one authenticated, paid call against a live AgentGate API.
 *
 *   AGENT_PRIVATE_KEY=0x... AGENT_ID=42 \
 *   pnpm --filter @agentgate/server smoke -- https://api.example.com
 *
 * The agent wallet needs a little of the payment token (and nothing else: x402 is gasless
 * for the payer). The call is capped at SMOKE_MAX_ATOMIC (default 100000 = 0.1 of a 6-dp token).
 * Exits non-zero on any unexpected result so it can gate a deploy pipeline.
 */
import { AgentGateClient, AgentGateError, signerFromPrivateKey } from "agentgate-client";

const base = (process.argv.slice(2).find((a) => a.startsWith("http")) ?? process.env.AGENTGATE_URL ?? "").replace(/\/+$/, "");
const key = process.env.AGENT_PRIVATE_KEY;
if (!base || !key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error("usage: AGENT_PRIVATE_KEY=0x… [AGENT_ID=n] smoke <api-base-url>");
  process.exit(2);
}

const fail = (msg: string): never => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};

const ready = await fetch(`${base}/ready`).catch(() => null);
if (!ready?.ok) fail(`${base}/ready is not healthy (${ready?.status ?? "unreachable"})`);
console.log("ok  /ready");

const cfg = (await (await fetch(`${base}/api/config/public`)).json()) as { chainId: number; asset: string; payTo: string };
console.log(`ok  config: chain ${cfg.chainId}, asset ${cfg.asset}`);

const agent = new AgentGateClient({
  signer: signerFromPrivateKey(key as `0x${string}`),
  ...(process.env.AGENT_ID ? { agentId: BigInt(process.env.AGENT_ID) } : {}),
  policy: {
    maxPerRequestAtomic: BigInt(process.env.SMOKE_MAX_ATOMIC ?? "100000"),
    allowedNetworks: [`eip155:${cfg.chainId}`],
    allowedAssets: [cfg.asset as `0x${string}`],
    allowedPayTo: [cfg.payTo as `0x${string}`],
  },
});

try {
  const r = await agent.request(`${base}/v1/market/price`);
  const body = await r.response.text();
  if (r.response.status !== 200) fail(`expected 200, got ${r.response.status}: ${body.slice(0, 200)}`);
  if (r.paidAtomic > 0n && !r.receipt?.transaction) fail("paid but no settlement receipt");
  console.log(`ok  served as "${r.tier}" for ${r.paidAtomic} atomic units${r.receipt?.transaction ? `, tx ${r.receipt.transaction}` : ""}`);

  const passport = await fetch(`${base}/api/passport/${agent.address}`);
  if (!passport.ok) fail(`passport lookup failed (${passport.status})`);
  const p = (await passport.json()) as { tier: { name: string }; activity: { requests: number } };
  console.log(`ok  passport: tier ${p.tier.name}, ${p.activity.requests} request(s) recorded`);
  console.log(`\nSmoke test passed for ${agent.address}`);
} catch (e) {
  if (e instanceof AgentGateError) fail(`${e.code}: ${e.message}`);
  fail((e as Error).message);
}
