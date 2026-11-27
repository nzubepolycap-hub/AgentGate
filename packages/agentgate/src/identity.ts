import { getAddress, isAddress, parseAbi, type Address } from "viem";
import { readOr, type Client } from "./chain.js";
import type { AgentIdentity, IdentityProvider } from "./types.js";

const erc721Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
]);

export interface Erc721IdentityOptions {
  client: Client;
  /** Agent ID ERC-721 collection. Holding >= 1 token is the credential. */
  collection: Address;
  /** Optional token id -> `name.ai` resolver (the real name mechanism is unverified). */
  resolveName?: (agentId: bigint) => Promise<string | null>;
}

/**
 * Identity = "this address owns a token in the Agent ID collection".
 *
 * Why the optional claimed id: ERC-8004 reputation is keyed by token id, but plain ERC-721 is
 * not enumerable. If the agent claims an id we verify `ownerOf(id) == signer` (a definitive,
 * spoof-proof check). Otherwise we fall back to `balanceOf >= 1` and try enumeration.
 */
export class Erc721IdentityProvider implements IdentityProvider {
  constructor(private readonly opts: Erc721IdentityOptions) {}

  async resolve(address: Address, claimedAgentId?: bigint | null): Promise<AgentIdentity> {
    const { client, collection } = this.opts;
    const none: AgentIdentity = { hasAgentId: false, agentId: null, name: null };

    if (claimedAgentId !== null && claimedAgentId !== undefined) {
      const owner = await readOr<Address | null>(
        "ownerOf",
        () => client.readContract({ address: collection, abi: erc721Abi, functionName: "ownerOf", args: [claimedAgentId] }),
        null,
      );
      if (owner && getAddress(owner) === getAddress(address)) {
        return { hasAgentId: true, agentId: claimedAgentId, name: await this.name(claimedAgentId) };
      }
      // A wrong claim must not grant identity via balance fallback: the agent lied about its id.
      return none;
    }

    const balance = await readOr<bigint>(
      "balanceOf",
      () => client.readContract({ address: collection, abi: erc721Abi, functionName: "balanceOf", args: [address] }),
      0n,
    );
    if (balance < 1n) return none;

    // Best effort: enumerable collections let us recover the token id for reputation lookups.
    const first = await readOr<bigint | null>(
      "tokenOfOwnerByIndex",
      () =>
        client.readContract({ address: collection, abi: erc721Abi, functionName: "tokenOfOwnerByIndex", args: [address, 0n] }),
      null,
    ).catch(() => null);
    return { hasAgentId: true, agentId: first, name: first !== null ? await this.name(first) : null };
  }

  private async name(agentId: bigint): Promise<string | null> {
    if (!this.opts.resolveName) return null;
    try {
      return await this.opts.resolveName(agentId);
    } catch {
      return null; // names are cosmetic; never fail auth because of them
    }
  }
}

export const isEvmAddress = (v: unknown): v is Address => typeof v === "string" && isAddress(v, { strict: false });
