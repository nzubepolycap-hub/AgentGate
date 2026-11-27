# Deploying AgentGate (BSC testnet first)

This is the real-life path: real contracts, real keys, real settlement. Nothing here uses the demo.

> **Never paste a private key into chat, an issue or a commit.** Keys live only in `deploy/server.env` on the host (git-ignored, mode 600) and in your shell for the deploy command.

## 0. What you need

| Item | Notes |
| --- | --- |
| Node >= 22.13, pnpm, Foundry | for building and deploying contracts |
| **Deployer wallet** | funded with test BNB from the [BSC testnet faucet](https://www.bnbchain.org/en/testnet-faucet) |
| **Provider wallet** | owns your on-chain tier rules. Can equal the deployer on testnet. Needs a little tBNB. |
| **Relayer wallet** (only if you settle in-process) | hot wallet that pays gas to submit `transferWithAuthorization`. Fund minimally. Use `FACILITATOR_URL` instead to avoid a hot key. |
| **`PAY_TO` address** | where revenue lands. Prefer a cold or multisig address. |
| **Agent ID collection address** | the real ERC-721 on BSC testnet. Not verifiable from this repo. |
| **An EIP-3009 token** | x402 `exact` needs `transferWithAuthorization`. See "Payment token" below. |
| **A domain** with DNS for `DOMAIN` and `api.DOMAIN` | for the Docker/Caddy stack |

## 1. Deploy the contracts

`TierRegistry` is always deployed. Mocks are opt-in per contract, so use the real Agent ID collection and mock only what does not exist yet:

```bash
cd contracts && forge build
export RPC_URL=https://data-seed-prebsc-1-s1.bnbchain.org:8545

# Registry only (you have a real Agent ID, ERC-8004 registry and EIP-3009 token):
forge script script/Deploy.s.sol --rpc-url $RPC_URL --private-key $DEPLOYER_KEY --broadcast

# Registry + a test token with EIP-3009 (testnet only; no real stablecoin to use yet):
DEPLOY_MOCK_USDC=true forge script script/Deploy.s.sol --rpc-url $RPC_URL --private-key $DEPLOYER_KEY --broadcast
```

The script prints `TIER_REGISTRY=…` (and `PAYMENT_ASSET=…` etc. for any mock). Copy them into the server env. Mocks are refused on chain 56.

Optionally verify on BscScan: `forge verify-contract <addr> src/TierRegistry.sol:TierRegistry --chain 97 --etherscan-api-key $KEY`.

### Payment token

x402's `exact` scheme settles with EIP-3009. Check the token before using it: `cast call $TOKEN "authorizationState(address,bytes32)(bool)" 0x0000000000000000000000000000000000000001 0x00…00 --rpc-url $RPC_URL`. A revert means it does **not** support EIP-3009 (common BSC USDT does not). Then either deploy an EIP-3009 token, or add x402's Permit2 method (not implemented here).

Set `TOKEN_DECIMALS` to the token's real decimals (`cast call $TOKEN "decimals()(uint8)"`). BSC stablecoins are often **18**, not 6. The server refuses to start if this is wrong.

## 2. Configure

```bash
cp deploy/server.env.example deploy/server.env
chmod 600 deploy/server.env
pnpm install
pnpm --filter @agentgate/server gen-secrets      # prints GATEWAY_SECRET and ADMIN_TOKEN
```

Fill `deploy/server.env`. Required: `RPC_URL`, `CHAIN_ID`, `AGENT_ID_COLLECTION`, `PAYMENT_ASSET`, `PAY_TO`, the two secrets, and one settlement path (`FACILITATOR_URL` or `RELAYER_PRIVATE_KEY`).

`TRUSTED_REVIEWERS` is the list of addresses whose ERC-8004 feedback counts. ERC-8004 requires a non-empty list for `getSummary` because open feedback is sybil-able; with none, every agent is "verified, unproven" and reputation never raises a tier.

The server validates all of this on boot and refuses to start on: placeholder or low-entropy secrets, zero addresses, an RPC on the wrong chain, addresses with no contract code, or a token whose decimals differ from `TOKEN_DECIMALS`.

## 3. Check, then run the real server (no Docker)

```bash
pnpm preflight   # lists every missing/invalid setting, checks the chain, contracts, token decimals and wallet gas
pnpm server      # builds, re-runs preflight, then starts the real server with deploy/server.env
curl localhost:8787/ready
pnpm dashboard   # second terminal
```

## 4. Ship with Docker

```bash
cp deploy/.env.example deploy/.env   # set DOMAIN and TOKEN_DECIMALS
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps     # server should become "healthy"
```

Caddy obtains HTTPS certificates automatically once DNS points at the host. The dashboard is at `https://DOMAIN`, the API at `https://api.DOMAIN`.

> The Dockerfiles were written but could not be built in the authoring environment (no Docker available). The steps they rely on (`pnpm deploy --legacy --prod`, Next standalone output, the booted server bundle) were each run and verified locally. Expect to fix small things on your first build and tell me what it prints.

## 5. Smoke test the real deployment

Use an agent wallet that holds an Agent ID and a little payment token:

```bash
AGENT_PRIVATE_KEY=0x… AGENT_ID=<token id> \
  pnpm --filter @agentgate/server smoke -- https://api.DOMAIN
```

It checks `/ready`, performs a real authenticated, paid call and confirms the Passport recorded it. Non-zero exit means do not announce.

Then open `https://DOMAIN/console`, sign in with your `ADMIN_TOKEN`, and:

1. confirm the agent appears under **Agents** with the expected tier,
2. under **Tier rules** save your prices and click **Publish on-chain**,
3. flag the agent and confirm its next request is served one tier lower.

## 6. Operating it

- **Backups**: the SQLite file lives in the `agentgate-data` volume. Snapshot it (`sqlite3 … ".backup"`), it holds the audit log and flags/bans.
- **Scaling**: `SqliteStore` is single-process. Run **one** server instance. For more, implement the `Store` interface on Postgres/Redis (rate limits and nonces must be shared).
- **Secrets**: rotating `GATEWAY_SECRET` logs out every agent session (they re-authenticate automatically). Rotating `ADMIN_TOKEN` just needs a restart.
- **Hot keys**: `RELAYER_PRIVATE_KEY` and `PROVIDER_PRIVATE_KEY` sign transactions from the server. Keep balances minimal, or prefer `FACILITATOR_URL` and publish tier rules from a separate machine.
- **Monitoring**: alert on `/ready` failing (RPC or DB down), and on rising `payment_failed` / `error` outcomes in the console.
- **Flags and bans** apply immediately. On-chain bans (`POST /api/admin/agents/:address/ban-onchain`) cost gas and are public.

## Known gaps (be honest with stakeholders)

- The real Agent ID address, name resolution and Binance Agentic Wallet signing are unverified from here. Identity is "owns a token in the configured ERC-721".
- No Permit2 payment method, so tokens without EIP-3009 are unsupported.
- Single-process storage, as above.
- The x402 `resource.url` in 402 responses shows `http://` behind the proxy (cosmetic; payment validity is unaffected).
