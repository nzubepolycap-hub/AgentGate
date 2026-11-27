<p align="center"><img src="apps/dashboard/public/logo.png" alt="AgentGate logo" width="96"></p>

# AgentGate

**Know-Your-Agent for the agent economy.** AgentGate lets any API, merchant or dApp decide which AI agents to serve, how much to charge them and how much to trust them, using **Agent ID** (ERC-721) for identity, **ERC-8004** for reputation and **x402** for payment.

```
 anonymous bot  ──►  402  $0.050   (full price, 5 req/min)
 nova.ai        ──►  200  $0.010   (Agent ID, no reputation yet: "verified, unproven")
 atlas.ai (92)  ──►  200  $0.001   (elite)
 atlas.ai flagged ─► 200  $0.005   (dropped one tier, instantly)
 sybil-1 banned ──►  403
```

## What is in the repo

| Path | What it is |
| --- | --- |
| [`packages/agentgate`](packages/agentgate) | The npm middleware. Framework-agnostic `Gateway` engine plus Express and Hono adapters, SQLite/in-memory stores. |
| [`packages/client`](packages/client) | Agent-side SDK. Signs the identity challenge, pays x402 invoices, enforces hard spend limits. |
| [`packages/mcp`](packages/mcp) | MCP server so Claude (or any MCP client) can call gated APIs and pay within limits. |
| [`apps/server`](apps/server) | Reference backend (Hono): demo gated API, public Passport API, provider console API. |
| [`apps/dashboard`](apps/dashboard) | Next.js + Tailwind: public Agent Passport page and provider console. |
| [`contracts`](contracts) | Foundry: `TierRegistry` (on-chain tier rules + ban list) and dev/test mocks. |

## Quickstart: the real server

```bash
pnpm install
(cd contracts && forge install --no-git foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.1.0 && forge build)
cp deploy/server.env.example deploy/server.env   # fill in (see docs/DEPLOY.md)

pnpm preflight    # checklist: tells you exactly what is missing or wrong
pnpm server       # REAL server: refuses to start until preflight passes
pnpm dashboard    # in a second terminal: http://localhost:3000
```

`pnpm server` runs against your real chain and contracts using `deploy/server.env`. There is no demo token and no mock.

### Local sandbox (optional, NOT the real server)

`pnpm sandbox` spins up a throwaway local chain with mock contracts and a public admin token, purely to explore the flow offline. Never use it for anything real.

## Running it for real

The demo above is for local exploration only (public admin token, mock contracts). For BSC testnet or mainnet follow **[docs/DEPLOY.md](docs/DEPLOY.md)**: contract deployment, validated configuration (the server refuses to boot on placeholder secrets, wrong chain, missing contracts or wrong token decimals), Docker + HTTPS via Caddy, and a post-deploy smoke test (`pnpm --filter @agentgate/server smoke -- https://api.example.com`).

## Use it in your API

```ts
import express from "express";
import { createPublicClient, http } from "viem";
import { bscTestnet } from "viem/chains";
import { Gateway, Erc721IdentityProvider, Erc8004ReputationProvider, HttpFacilitator, DEFAULT_TIER_TABLE } from "agentgate";
import { SqliteStore } from "agentgate/sqlite";
import { agentGate } from "agentgate/express";

const client = createPublicClient({ chain: bscTestnet, transport: http(process.env.RPC_URL) });

const gateway = new Gateway({
  chainId: 97,
  secret: process.env.GATEWAY_SECRET!, // >= 32 bytes, stable across restarts
  client,
  identity: new Erc721IdentityProvider({ client, collection: AGENT_ID_COLLECTION }),
  reputation: new Erc8004ReputationProvider({ client, registry: REPUTATION_REGISTRY, trustedReviewers: [REVIEWER] }),
  store: new SqliteStore("./agentgate.db"),
  tiers: DEFAULT_TIER_TABLE,
  payment: { chainId: 97, asset: USDC, tokenName: "USD Coin", tokenVersion: "2", payTo: MERCHANT, facilitator: new HttpFacilitator({ url: FACILITATOR_URL }) },
  domain: "api.example.com",
});

const app = express();
app.use("/api", agentGate(gateway)); // one line; the caller is on req.agent
```

Hono: `app.use("/api/*", agentGate(gateway))` from `agentgate/hono`; read `c.get("agent")`.

### Agent side

```ts
import { AgentGateClient, signerFromPrivateKey } from "agentgate-client";

const agent = new AgentGateClient({
  signer: signerFromPrivateKey(process.env.AGENT_KEY as `0x${string}`),
  agentId: 42n,
  policy: { maxPerRequestAtomic: 20_000n, budgetAtomic: 1_000_000n, allowedNetworks: ["eip155:97"] },
});
const { response, paidAtomic, receipt } = await agent.request("https://api.example.com/api/data");
```

### Claude / MCP

```json
{ "mcpServers": { "agentgate": { "command": "npx", "args": ["agentgate-mcp"], "env": {
  "AGENT_PRIVATE_KEY": "0x…", "AGENT_ID": "42",
  "AGENTGATE_ALLOWED_HOSTS": "api.example.com",
  "AGENTGATE_MAX_PAYMENT_ATOMIC": "20000", "AGENTGATE_BUDGET_ATOMIC": "1000000" } } } }
```

There is no default spending: the host allowlist and the per-request cap are required.

## How a request is decided

1. **Identity.** Unauthenticated calls are treated as *anonymous* and receive a signed, single-use challenge in `agentgate-challenge`. The agent signs a SIWE-style message (EIP-191; ERC-1271 wallets supported) binding domain, address, Agent ID, chain and nonce, and receives a short-lived session. The SDK refuses to sign a challenge issued for a different host.
2. **Credential.** The signer must own the claimed token in the Agent ID collection (`ownerOf`), or hold `balanceOf >= 1`.
3. **Reputation.** ERC-8004 `getSummary` over *reviewers you trust*, normalised to 0-100. No data means "verified, unproven" (first tier).
4. **Tier** sets price and rate limit. Banned: 403. Flagged: dropped N tiers. Anonymous: provider policy (priced or rejected).
5. **Payment.** x402 v2 `exact` scheme with EIP-3009. Flow is verify, run handler, settle. Handler errors are never charged.

## Security properties (tested)

- Challenges are HMAC-signed, audience-bound, expiring and single-use; the server rebuilds the signed message from the token, never from client fields.
- Identity/RPC failures fail **closed** (503), never as "anonymous". Reputation failures degrade to the *lowest* verified tier.
- Payment authorizations are replay-guarded at the gateway and on-chain (EIP-3009 nonce); amount, recipient, asset and network are checked against what the server asked for, not what the client echoes.
- The client enforces per-request cap, rolling budget, host/network/asset/recipient allowlists, and counts unsettled authorizations as pending spend.
- The MCP server never lets the model set identity/payment headers and never logs the key.
- Admin API uses a constant-time bearer comparison; CORS is an explicit allowlist.

## Verified vs. assumed

Checked against the published specs while building: x402 v2 wire format (`PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`, CAIP-2 networks, EIP-3009 `exact`) and the ERC-8004 `getSummary(agentId, clientAddresses, tag1, tag2)` read signature (draft; `clientAddresses` must be non-empty).

**Not verifiable from here, so isolated behind interfaces and configuration:**

- The real Binance **Agent ID** collection address, whether it is enumerable, and how `name.ai` resolves. We use "owns a token in a configured ERC-721"; names come from an optional resolver plus the provider's own index.
- Whether the **Binance Agentic Wallet** exposes `personal_sign` / EIP-712 signing. `AgentSigner` is a 3-member interface; wrap whatever it exposes.
- A BSC stablecoin with **EIP-3009**. Common BSC USDT does not implement it; mainnet needs an EIP-3009 token or x402's Permit2 method (not implemented). `MockUSDC` implements EIP-3009 for dev.
- The real ERC-8004 deployment addresses on BSC.

## Production notes

- `SqliteStore` is single-process. For multiple instances implement the small async `Store` interface on Postgres/Redis (rate limits and nonces must be shared).
- Keep `GATEWAY_SECRET` stable; rotating it invalidates live sessions.
- `LocalFacilitator` settles from a hot relayer key; prefer a hosted facilitator in production.
- Set `TOKEN_DECIMALS` to the payment token's real decimals (often 18 on BSC). Default prices scale with it, and the server verifies it on boot.
- Paid Express routes are buffered until settlement; do not stream on priced routes.
- Mocks refuse to deploy on chain id 56.

## Tests

```bash
pnpm -r test                    # packages + e2e against a real anvil chain
cd contracts && forge test      # 25 tests incl. fuzzing
```

## License

MIT
