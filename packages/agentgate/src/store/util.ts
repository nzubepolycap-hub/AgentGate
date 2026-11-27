import type { Outcome } from "../types.js";

export const normAddr = (a: string): string => a.toLowerCase();

/** `Alice.AI` -> `alice`. Names are stored without the `.ai` suffix. */
export function normName(n: string): string {
  return n.trim().toLowerCase().replace(/\.ai$/, "");
}

export const BLOCKED_OUTCOMES: ReadonlySet<Outcome> = new Set<Outcome>([
  "banned",
  "rate_limited",
  "rejected_unverified",
  "payment_failed",
]);

export const clampLimit = (n: number | undefined, def = 50, max = 500): number =>
  Math.min(max, Math.max(1, Math.trunc(n ?? def)));
