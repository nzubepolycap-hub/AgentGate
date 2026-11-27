/** Local-chain helpers shared by the e2e test and the demo: spawn anvil, deploy the contracts. */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
] as const satisfies readonly Hex[];

export async function startAnvil(port: number, chainId = 97): Promise<{ proc: ChildProcess; rpc: string }> {
  const proc = spawn("anvil", ["--port", String(port), "--chain-id", String(chainId), "--silent"], { stdio: "ignore" });
  const rpc = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return { proc, rpc };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("anvil did not start (is Foundry installed?)");
}

const out = (name: string) => fileURLToPath(new URL(`../../../contracts/out/${name}.sol/${name}.json`, import.meta.url));
const artifact = (name: string) => {
  const j = JSON.parse(readFileSync(out(name), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};

export async function deployAll(rpc: string, chainId = 97) {
  const chain = defineChain({ id: chainId, name: "local", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const deployer = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(ANVIL_KEYS[0]) });
  const deploy = async (name: string): Promise<Address> => {
    const a = artifact(name);
    const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error(`${name} deploy failed`);
    return r.contractAddress;
  };
  return {
    chain,
    publicClient,
    deployer,
    agentId: await deploy("MockAgentID"),
    reputation: await deploy("MockReputationRegistry"),
    usdc: await deploy("MockUSDC"),
    tierRegistry: await deploy("TierRegistry"),
    abis: {
      agentId: artifact("MockAgentID").abi,
      reputation: artifact("MockReputationRegistry").abi,
      usdc: artifact("MockUSDC").abi,
    },
    wallet: (pk: Hex) => createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(pk) }),
  };
}
