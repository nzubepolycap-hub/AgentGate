import { parseAbi, type Address, type PublicClient } from "viem";
import type { Env } from "./env.js";

const decimalsAbi = parseAbi(["function decimals() view returns (uint8)"]);

/**
 * Refuses to boot against a misconfigured chain: wrong network, addresses with no contract
 * code, or a token whose decimals differ from the configured pricing. Every failure here
 * would otherwise surface later as silent mis-pricing or "everyone is anonymous".
 */
export async function preflight(env: Env, client: PublicClient): Promise<string[]> {
  const problems: string[] = [];
  const chainId = await client.getChainId().catch((e: Error) => {
    throw new Error(`RPC unreachable at startup: ${e.message.split("\n")[0]}`);
  });
  if (chainId !== env.CHAIN_ID) problems.push(`RPC reports chain ${chainId} but CHAIN_ID=${env.CHAIN_ID}`);

  const contracts: [string, string | undefined][] = [
    ["AGENT_ID_COLLECTION", env.AGENT_ID_COLLECTION],
    ["PAYMENT_ASSET", env.PAYMENT_ASSET],
    ["REPUTATION_REGISTRY", env.REPUTATION_REGISTRY],
    ["TIER_REGISTRY", env.TIER_REGISTRY],
  ];
  for (const [name, addr] of contracts) {
    if (!addr) continue;
    const code = await client.getCode({ address: addr as Address });
    if (!code || code === "0x") problems.push(`${name} ${addr} has no contract code on chain ${chainId}`);
  }

  if (!problems.some((p) => p.startsWith("PAYMENT_ASSET"))) {
    try {
      const dec = await client.readContract({ address: env.PAYMENT_ASSET as Address, abi: decimalsAbi, functionName: "decimals" });
      if (dec !== env.TOKEN_DECIMALS) problems.push(`PAYMENT_ASSET has ${dec} decimals but TOKEN_DECIMALS=${env.TOKEN_DECIMALS}`);
    } catch {
      problems.push("PAYMENT_ASSET does not implement decimals(); is it an ERC-20?");
    }
  }
  return problems;
}
