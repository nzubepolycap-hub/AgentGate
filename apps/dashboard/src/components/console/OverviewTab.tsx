"use client";

import { useState } from "react";
import type { Overview } from "@/lib/api";
import { usd } from "@/lib/format";
import { Card, ErrorNote, Stat } from "@/components/ui";
import type { AdminCall } from "./Console";
import { usePolling } from "./useAdmin";

const WINDOWS = [
  { hours: 24, label: "24 hours" },
  { hours: 168, label: "7 days" },
] as const;

function Chart({ series }: { series: Overview["series"] }) {
  const W = 640;
  const H = 140;
  const max = Math.max(1, ...series.map((b) => b.requests + b.blocked));
  const bw = W / Math.max(1, series.length);
  const gap = Math.min(2, bw * 0.15);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Requests over time: served and blocked" className="w-full">
      <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--line)" />
      {series.map((b, i) => {
        const served = (b.requests / max) * (H - 8);
        const blocked = (b.blocked / max) * (H - 8);
        const x = i * bw + gap / 2;
        return (
          <g key={b.start}>
            <title>{`${new Date(b.start).toLocaleString()}: ${b.requests} served, ${b.blocked} blocked`}</title>
            <rect x={x} y={H - served} width={Math.max(1, bw - gap)} height={served} fill="var(--brand)" rx="1.5" />
            <rect x={x} y={H - served - blocked} width={Math.max(1, bw - gap)} height={blocked} fill="var(--bad)" rx="1.5" />
          </g>
        );
      })}
    </svg>
  );
}

export function OverviewTab({ call }: { call: AdminCall }) {
  const [hours, setHours] = useState<number>(24);
  const { data, error } = usePolling(() => call<Overview>(`/api/admin/overview?hours=${hours}`), 5000, [hours, call]);

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <p className="text-sm text-muted">Loading…</p>;
  const s = data.stats;

  return (
    <div className="space-y-5">
      {error ? <ErrorNote>{error} (showing last data)</ErrorNote> : null}
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Traffic</h2>
        <div className="flex gap-1 rounded-lg border border-line p-0.5" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button
              key={w.hours}
              onClick={() => setHours(w.hours)}
              aria-pressed={hours === w.hours}
              className={`rounded-md px-3 py-1 text-xs font-medium ${hours === w.hours ? "bg-brand text-brand-ink" : "text-muted hover:text-ink"}`}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Stat label="Revenue settled" value={usd(s.revenueAtomic)} hint={`${s.paidRequests} paid requests`} />
        <Stat label="Requests served" value={s.requests.toLocaleString()} hint={`${s.uniqueAgents} unique agents`} />
        <Stat
          label="Blocked or challenged"
          value={Object.entries(s.byOutcome)
            .filter(([k]) => k !== "served")
            .reduce((a, [, v]) => a + v, 0)
            .toLocaleString()}
          hint={`${data.counts.flagged} flagged · ${data.counts.banned} banned agents`}
        />
      </div>

      <Card>
        <div className="mb-2 flex items-center gap-4 text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 rounded-sm bg-brand" /> Served
          </span>
          <span className="flex items-center gap-1.5">
            <i className="inline-block h-2.5 w-2.5 rounded-sm bg-bad" /> Blocked
          </span>
        </div>
        <Chart series={data.series} />
      </Card>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <h3 className="mb-2 text-sm font-medium">Served by tier</h3>
          <Breakdown rows={s.byTier} empty="Nothing served yet." />
        </Card>
        <Card>
          <h3 className="mb-2 text-sm font-medium">Outcomes</h3>
          <Breakdown rows={s.byOutcome} empty="No traffic yet." />
        </Card>
      </div>
    </div>
  );
}

function Breakdown({ rows, empty }: { rows: Record<string, number>; empty: string }) {
  const entries = Object.entries(rows).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <dl className="tabular space-y-1.5 text-sm">
      {entries.map(([k, v]) => (
        <div key={k} className="flex justify-between">
          <dt className="text-muted">{k.replaceAll("_", " ")}</dt>
          <dd>{v.toLocaleString()}</dd>
        </div>
      ))}
    </dl>
  );
}
