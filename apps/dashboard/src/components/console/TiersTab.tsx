"use client";

import { useCallback, useEffect, useState } from "react";
import type { TierTableJson } from "@/lib/api";
import { fromAtomic, toAtomic } from "@/lib/format";
import { Card, ErrorNote } from "@/components/ui";
import type { AdminCall } from "./Console";

interface Row {
  name: string;
  minScore: string;
  price: string;
  rate: string;
}
interface Draft {
  rows: Row[];
  anonReject: boolean;
  anonPrice: string;
  anonRate: string;
  flagDemotion: string;
}

const toDraft = (t: TierTableJson): Draft => ({
  rows: t.tiers.map((x) => ({ name: x.name, minScore: String(x.minScore), price: fromAtomic(x.priceAtomic), rate: String(x.rateLimitPerMin) })),
  anonReject: t.anonymous.reject,
  anonPrice: fromAtomic(t.anonymous.priceAtomic),
  anonRate: String(t.anonymous.rateLimitPerMin),
  flagDemotion: String(t.flagDemotion),
});

/** Throws a readable message; the server re-validates everything authoritatively. */
function fromDraft(d: Draft): TierTableJson {
  const int = (v: string, label: string) => {
    if (!/^\d+$/.test(v.trim())) throw new Error(`${label} must be a whole number`);
    return Number(v);
  };
  return {
    tiers: d.rows.map((r, i) => ({
      name: r.name.trim(),
      minScore: int(r.minScore, `Tier ${i + 1} min. reputation`),
      priceAtomic: toAtomic(r.price).toString(),
      rateLimitPerMin: int(r.rate, `Tier ${i + 1} rate limit`),
    })),
    anonymous: { reject: d.anonReject, priceAtomic: toAtomic(d.anonPrice).toString(), rateLimitPerMin: int(d.anonRate, "Anonymous rate limit") },
    flagDemotion: int(d.flagDemotion, "Flag demotion"),
  };
}

const inputCls = "w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-sm tabular";

export function TiersTab({ call }: { call: AdminCall }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [source, setSource] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await call<{ source: string; table: TierTableJson }>("/api/admin/tiers");
      setDraft(toDraft(r.table));
      setSource(r.source);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [call]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(label: string, fn: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const msg = await fn();
      setInfo(msg || `${label} succeeded.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run("Save", async () => {
      await call("/api/admin/tiers", { method: "PUT", body: JSON.stringify(fromDraft(draft!)) });
      await load();
      return "Saved. New rules apply to the next request.";
    });

  const reset = () =>
    run("Reset", async () => {
      await call("/api/admin/tiers", { method: "DELETE" });
      await load();
      return "Console override removed. Using on-chain or default rules.";
    });

  const publish = () =>
    run("Publish", async () => {
      const r = await call<{ transactions: string[] }>("/api/admin/tiers/publish", { method: "POST" });
      return `Published on-chain in ${r.transactions.length} transactions.`;
    });

  if (!draft) return error ? <ErrorNote>{error}</ErrorNote> : <p className="text-sm text-muted">Loading…</p>;

  const patchRow = (i: number, p: Partial<Row>) => setDraft({ ...draft, rows: draft.rows.map((r, j) => (j === i ? { ...r, ...p } : r)) });

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted">
        Rules in effect come from: <strong className="text-ink">{source}</strong>. Prices are in USD of the payment token. Tiers must be
        in ascending order of minimum reputation, and the first tier must start at 0.
      </p>

      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {info ? (
        <p role="status" className="rounded-lg border border-ok/40 bg-ok/10 px-4 py-3 text-sm text-ok">
          {info}
        </p>
      ) : null}

      <Card className="space-y-3 overflow-x-auto">
        <h2 className="text-sm font-medium">Agent ID holders</h2>
        <table className="w-full min-w-[34rem] text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-muted">
            <tr>
              <th className="pb-2 pr-3 font-medium">Name</th>
              <th className="pb-2 pr-3 font-medium">Min. reputation</th>
              <th className="pb-2 pr-3 font-medium">Price / request ($)</th>
              <th className="pb-2 pr-3 font-medium">Rate limit / min</th>
              <th className="pb-2 font-medium">
                <span className="sr-only">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {draft.rows.map((r, i) => (
              <tr key={i}>
                <td className="py-1 pr-3">
                  <input aria-label={`Tier ${i + 1} name`} className={inputCls} value={r.name} onChange={(e) => patchRow(i, { name: e.target.value })} />
                </td>
                <td className="py-1 pr-3">
                  <input aria-label={`Tier ${i + 1} min reputation`} inputMode="numeric" className={inputCls} value={r.minScore} onChange={(e) => patchRow(i, { minScore: e.target.value })} />
                </td>
                <td className="py-1 pr-3">
                  <input aria-label={`Tier ${i + 1} price`} inputMode="decimal" className={inputCls} value={r.price} onChange={(e) => patchRow(i, { price: e.target.value })} />
                </td>
                <td className="py-1 pr-3">
                  <input aria-label={`Tier ${i + 1} rate limit`} inputMode="numeric" className={inputCls} value={r.rate} onChange={(e) => patchRow(i, { rate: e.target.value })} />
                </td>
                <td className="py-1">
                  <button
                    onClick={() => setDraft({ ...draft, rows: draft.rows.filter((_, j) => j !== i) })}
                    disabled={draft.rows.length <= 1}
                    aria-label={`Remove tier ${i + 1}`}
                    className="rounded-md px-2 py-1 text-muted hover:text-bad disabled:opacity-30"
                  >
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button
          onClick={() => setDraft({ ...draft, rows: [...draft.rows, { name: "", minScore: "", price: "0.01", rate: "60" }] })}
          disabled={draft.rows.length >= 8}
          className="rounded-md border border-line px-3 py-1.5 text-xs font-medium hover:bg-line/40 disabled:opacity-40"
        >
          Add tier
        </button>
      </Card>

      <Card className="space-y-3">
        <h2 className="text-sm font-medium">Callers without an Agent ID</h2>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.anonReject} onChange={(e) => setDraft({ ...draft, anonReject: e.target.checked })} />
          Reject them outright (403)
        </label>
        <div className="grid max-w-md grid-cols-2 gap-3">
          <label className="text-xs text-muted">
            Price / request ($)
            <input disabled={draft.anonReject} className={`${inputCls} mt-1 disabled:opacity-50`} value={draft.anonPrice} onChange={(e) => setDraft({ ...draft, anonPrice: e.target.value })} />
          </label>
          <label className="text-xs text-muted">
            Rate limit / min
            <input disabled={draft.anonReject} className={`${inputCls} mt-1 disabled:opacity-50`} value={draft.anonRate} onChange={(e) => setDraft({ ...draft, anonRate: e.target.value })} />
          </label>
        </div>
        <label className="block max-w-xs text-xs text-muted">
          Tiers a flagged agent drops
          <input className={`${inputCls} mt-1`} value={draft.flagDemotion} onChange={(e) => setDraft({ ...draft, flagDemotion: e.target.value })} />
        </label>
      </Card>

      <div className="flex flex-wrap gap-2">
        <button onClick={save} disabled={busy} className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-brand-ink hover:opacity-90 disabled:opacity-50">
          Save rules
        </button>
        <button onClick={reset} disabled={busy} className="rounded-lg border border-line px-4 py-2 text-sm font-medium hover:bg-line/40 disabled:opacity-50">
          Remove console override
        </button>
        <button onClick={publish} disabled={busy} className="rounded-lg border border-line px-4 py-2 text-sm font-medium hover:bg-line/40 disabled:opacity-50" title="Writes the active rules to the TierRegistry contract">
          Publish on-chain
        </button>
      </div>
    </div>
  );
}
