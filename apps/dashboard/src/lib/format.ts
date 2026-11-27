/**
 * Decimals of the payment token. Must match the server's TOKEN_DECIMALS (many BSC stablecoins use 18,
 * USDC-style tokens use 6). Inlined at build time.
 */
export const TOKEN_DECIMALS = Number(process.env.NEXT_PUBLIC_TOKEN_DECIMALS ?? 6);

/** Atomic units -> "$0.010". BigInt-safe, no float drift. */
export function usd(atomic: string | bigint, decimals = TOKEN_DECIMALS, places = 3): string {
  const v = typeof atomic === "bigint" ? atomic : BigInt(atomic);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, places);
  return `$${whole.toString()}.${frac}`;
}

/** "0.01" -> 10000n. Throws on invalid input or excess precision. */
export function toAtomic(input: string, decimals = TOKEN_DECIMALS): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!m) throw new Error(`Invalid amount "${input}"`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimals`);
  return BigInt(m[1]! + frac.padEnd(decimals, "0"));
}

/** Atomic -> plain decimal string for editing ("10000" -> "0.01"). */
export function fromAtomic(atomic: string, decimals = TOKEN_DECIMALS): string {
  const v = BigInt(atomic);
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${v / base}.${frac}` : `${v / base}`;
}

export const short = (a: string, n = 6) => `${a.slice(0, n + 2)}…${a.slice(-4)}`;

export function ago(ts: number | null, now = Date.now()): string {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
