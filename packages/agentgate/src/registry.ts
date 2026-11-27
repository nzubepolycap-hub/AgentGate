import { getAddress, parseAbi, type Address } from "viem";
import { readOr, type Client } from "./chain.js";
import { validateTierTable } from "./tiers.js";
import type { TierTable } from "./types.js";

export const tierRegistryAbi = parseAbi([
  "struct Tier { string name; uint8 minScore; uint128 priceAtomic; uint32 rateLimitPerMin; }",
  "struct Policy { uint128 unverifiedPriceAtomic; uint32 unverifiedRateLimitPerMin; bool rejectUnverified; uint64 version; }",
  "function setTiers(Tier[] tiers)",
  "function setPolicy(uint128 unverifiedPriceAtomic, uint32 unverifiedRateLimitPerMin, bool rejectUnverified)",
  "function setBanned(address agent, bool banned)",
  "function getTiers(address provider) view returns (Tier[])",
  "function getPolicy(address provider) view returns (Policy)",
  "function isBanned(address provider, address agent) view returns (bool)",
]);

export interface TierRegistryReaderOptions {
  client: Client;
  registry: Address;
  /** The provider address whose published configuration we follow. */
  provider: Address;
  /** Local value for things the contract does not store. */
  flagDemotion?: number;
}

/** Reads a provider's published tier table / ban list from the on-chain TierRegistry. */
export class TierRegistryReader {
  constructor(private readonly o: TierRegistryReaderOptions) {}

  /** `null` when the provider has not published tiers (callers fall back to local config). */
  async getTierTable(): Promise<TierTable | null> {
    const { client, registry, provider } = this.o;
    const [tiers, policy] = await Promise.all([
      readOr("getTiers", () => client.readContract({ address: registry, abi: tierRegistryAbi, functionName: "getTiers", args: [provider] }), null),
      readOr("getPolicy", () => client.readContract({ address: registry, abi: tierRegistryAbi, functionName: "getPolicy", args: [provider] }), null),
    ]);
    if (!tiers || tiers.length === 0 || !policy) return null;
    return validateTierTable({
      tiers: tiers.map((t) => ({
        name: t.name,
        minScore: t.minScore,
        priceAtomic: t.priceAtomic,
        rateLimitPerMin: t.rateLimitPerMin,
      })),
      anonymous: {
        reject: policy.rejectUnverified,
        priceAtomic: policy.unverifiedPriceAtomic,
        rateLimitPerMin: policy.unverifiedRateLimitPerMin || 1,
      },
      flagDemotion: this.o.flagDemotion ?? 1,
    });
  }

  async isBanned(agent: Address): Promise<boolean> {
    const { client, registry, provider } = this.o;
    return readOr(
      "isBanned",
      () => client.readContract({ address: registry, abi: tierRegistryAbi, functionName: "isBanned", args: [provider, getAddress(agent)] }),
      false,
    );
  }
}
