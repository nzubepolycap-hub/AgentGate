import { describe, expect, it } from "vitest";
import { ago, fromAtomic, short, toAtomic, usd } from "./format";

describe("format", () => {
  it("usd is exact", () => {
    expect(usd("10000")).toBe("$0.010");
    expect(usd("1")).toBe("$0.000");
    expect(usd("123456789")).toBe("$123.456");
    expect(usd(0n)).toBe("$0.000");
  });

  it("toAtomic parses and validates", () => {
    expect(toAtomic("0.01")).toBe(10_000n);
    expect(toAtomic("5")).toBe(5_000_000n);
    expect(() => toAtomic("0.0000001")).toThrow();
    expect(() => toAtomic("-1")).toThrow();
    expect(() => toAtomic("")).toThrow();
  });

  it("fromAtomic round-trips with toAtomic", () => {
    for (const s of ["0", "0.01", "5", "0.000001", "12.5"]) expect(fromAtomic(toAtomic(s).toString())).toBe(s);
  });

  it("short + ago", () => {
    expect(short("0x1234567890abcdef1234567890abcdef12345678")).toBe("0x123456…5678");
    expect(ago(null)).toBe("never");
    expect(ago(1000, 61_000)).toBe("1m ago");
    expect(ago(1000, 5000)).toBe("4s ago");
  });
});

describe("non-6-decimal tokens", () => {
  it("formats and parses 18-decimal amounts exactly", () => {
    expect(usd("10000000000000000", 18)).toBe("$0.010");
    expect(toAtomic("0.01", 18)).toBe(10n ** 16n);
    expect(fromAtomic((10n ** 16n).toString(), 18)).toBe("0.01");
  });
});
