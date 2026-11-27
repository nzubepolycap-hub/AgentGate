import { describe, expect, it } from "vitest";
import { DEFAULT_TIER_TABLE, parseUnits, resolveTier, tierTableFromJson, tierTableToJson, validateTierTable } from "../src/tiers.js";

describe("parseUnits", () => {
  it("parses decimals exactly", () => {
    expect(parseUnits("0.01")).toBe(10_000n);
    expect(parseUnits("1")).toBe(1_000_000n);
    expect(parseUnits("0.000001")).toBe(1n);
  });
  it("rejects bad input and excess precision", () => {
    expect(() => parseUnits("0.0000001")).toThrow();
    expect(() => parseUnits("-1")).toThrow();
    expect(() => parseUnits("abc")).toThrow();
  });
});

describe("resolveTier", () => {
  const t = DEFAULT_TIER_TABLE;
  it("rejects banned before anything else", () => {
    expect(resolveTier(t, { hasAgentId: true, status: "banned", score: 99 })).toMatchObject({ action: "reject", reason: "banned" });
  });
  it("anonymous gets anonymous policy, or rejection", () => {
    const r = resolveTier(t, { hasAgentId: false, status: "ok", score: null });
    expect(r).toMatchObject({ action: "serve", tier: { name: "anonymous" } });
    const strict = { ...t, anonymous: { ...t.anonymous, reject: true } };
    expect(resolveTier(strict, { hasAgentId: false, status: "ok", score: null })).toMatchObject({ action: "reject", reason: "unverified" });
  });
  it("unproven holders land in the first tier", () => {
    expect(resolveTier(t, { hasAgentId: true, status: "ok", score: null })).toMatchObject({ tier: { name: "verified" }, tierIndex: 0 });
  });
  it("reputation raises tier at exact boundaries", () => {
    const name = (s: number) => (resolveTier(t, { hasAgentId: true, status: "ok", score: s }) as any).tier.name;
    expect(name(0)).toBe("verified");
    expect(name(49)).toBe("verified");
    expect(name(50)).toBe("trusted");
    expect(name(84)).toBe("trusted");
    expect(name(85)).toBe("elite");
    expect(name(100)).toBe("elite");
  });
  it("flagged agents drop a tier but never below the first", () => {
    const name = (s: number | null) => (resolveTier(t, { hasAgentId: true, status: "flagged", score: s }) as any).tier.name;
    expect(name(90)).toBe("trusted");
    expect(name(60)).toBe("verified");
    expect(name(null)).toBe("verified");
  });
  it("is monotonic in score", () => {
    let last = -1;
    for (let s = 0; s <= 100; s++) {
      const r = resolveTier(t, { hasAgentId: true, status: "ok", score: s });
      if (r.action !== "serve") throw new Error("unexpected");
      expect(r.tierIndex).toBeGreaterThanOrEqual(last);
      last = r.tierIndex;
    }
  });
});

describe("validateTierTable / JSON", () => {
  it("round-trips", () => {
    expect(tierTableFromJson(tierTableToJson(DEFAULT_TIER_TABLE))).toEqual(DEFAULT_TIER_TABLE);
  });
  it("rejects invalid tables", () => {
    const bad = (mut: (t: any) => void) => {
      const j = structuredClone(tierTableToJson(DEFAULT_TIER_TABLE));
      mut(j);
      return () => tierTableFromJson(j);
    };
    expect(bad((j) => (j.tiers[0].minScore = 5))).toThrow(/first tier/);
    expect(bad((j) => (j.tiers[2].minScore = 50))).toThrow(/ascending/);
    expect(bad((j) => (j.tiers[1].minScore = 101))).toThrow();
    expect(bad((j) => (j.tiers[1].rateLimitPerMin = 0))).toThrow();
    expect(bad((j) => (j.tiers[1].priceAtomic = "-1"))).toThrow();
    expect(bad((j) => (j.tiers[1].priceAtomic = 5))).toThrow();
    expect(bad((j) => (j.tiers[1].name = "anonymous"))).toThrow(/reserved/);
    expect(bad((j) => (j.tiers = []))).toThrow();
    expect(() => tierTableFromJson(null)).toThrow();
    expect(() => validateTierTable({ ...DEFAULT_TIER_TABLE, flagDemotion: -1 })).toThrow();
  });
});

describe("defaultTierTable", () => {
  it("scales prices with token decimals", async () => {
    const { defaultTierTable } = await import("../src/tiers.js");
    expect(defaultTierTable(6).tiers[0]!.priceAtomic).toBe(10_000n);
    expect(defaultTierTable(18).tiers[0]!.priceAtomic).toBe(10n ** 16n);
    expect(() => validateTierTable(defaultTierTable(18))).not.toThrow();
  });
});
