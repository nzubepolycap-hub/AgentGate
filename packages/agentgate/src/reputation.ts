import { getAddress, parseAbi, type Address } from "viem";
import { readOr, type Client } from "./chain.js";
import type { ReputationProvider, ReputationResult } from "./types.js";

const reputationAbi = parseAbi([
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
]);

export interface Erc8004ReputationOptions {
  client: Client;
  registry: Address;
  /**
   * Reviewer addresses whose feedback this provider trusts. ERC-8004 *requires* a non-empty
   * list for `getSummary` because unfiltered feedback is trivially sybil-able, so with no
   * reviewers we report "unproven" instead of calling.
   */
  trustedReviewers: Address[];
  tag1?: string;
  tag2?: string;
  /** Ignore the score until this many feedback entries exist (default 1). */
  minFeedbackCount?: number;
  /** Value that maps to a score of 100 (default 100, i.e. feedback is already 0..100). */
  scaleMax?: number;
}

/** Reads an ERC-8004 ReputationRegistry summary and normalises it to a 0..100 score. */
export class Erc8004ReputationProvider implements ReputationProvider {
  private readonly reviewers: Address[];
  constructor(private readonly opts: Erc8004ReputationOptions) {
    this.reviewers = opts.trustedReviewers.map((a) => getAddress(a));
  }

  async getReputation(agentId: bigint): Promise<ReputationResult> {
    const unproven: ReputationResult = { score: null, count: 0, source: "erc8004" };
    if (this.reviewers.length === 0) return unproven;

    const { client, registry, tag1 = "", tag2 = "", minFeedbackCount = 1, scaleMax = 100 } = this.opts;
    const res = await readOr<readonly [bigint, bigint, number] | null>(
      "getSummary",
      () =>
        client.readContract({
          address: registry,
          abi: reputationAbi,
          functionName: "getSummary",
          args: [agentId, this.reviewers, tag1, tag2],
        }),
      null,
    );
    if (!res) return unproven;

    const [count, value, decimals] = res;
    if (count < BigInt(minFeedbackCount)) return { ...unproven, count: Number(count) };

    // value / 10^decimals, computed in fixed-point to avoid float drift on huge values.
    const scaled = Number(value) / 10 ** decimals;
    const score = Math.round(Math.min(100, Math.max(0, (scaled / scaleMax) * 100)));
    return { score, count: Number(count), source: "erc8004" };
  }
}

/** Fixed scores, for tests and demos without an ERC-8004 deployment. */
export class StaticReputationProvider implements ReputationProvider {
  constructor(private readonly scores: Map<bigint, number>) {}
  async getReputation(agentId: bigint): Promise<ReputationResult> {
    const score = this.scores.get(agentId);
    return { score: score ?? null, count: score === undefined ? 0 : 1, source: "static" };
  }
}
