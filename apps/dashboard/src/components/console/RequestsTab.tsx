"use client";

import type { RequestRow } from "@/lib/api";
import { ago, short, usd } from "@/lib/format";
import { Card, ErrorNote, Mono, TierBadge } from "@/components/ui";
import type { AdminCall } from "./Console";
import { usePolling } from "./useAdmin";

const OUTCOME_STYLE: Record<string, string> = {
  served: "text-ok",
  payment_required: "text-muted",
  challenged: "text-muted",
  rate_limited: "text-warn",
  rejected_unverified: "text-bad",
  banned: "text-bad",
  payment_failed: "text-bad",
  error: "text-bad",
};

export function RequestsTab({ call }: { call: AdminCall }) {
  const { data, error } = usePolling(() => call<{ requests: RequestRow[] }>("/api/admin/requests?limit=100"), 3000, [call]);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">Latest 100 requests, refreshed every few seconds.</p>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[50rem] text-left text-sm">
          <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
            <tr>
              <th className="px-4 py-3 font-medium">When</th>
              <th className="px-4 py-3 font-medium">Caller</th>
              <th className="px-4 py-3 font-medium">Route</th>
              <th className="px-4 py-3 font-medium">Tier</th>
              <th className="px-4 py-3 font-medium">Outcome</th>
              <th className="px-4 py-3 text-right font-medium">Charged</th>
            </tr>
          </thead>
          <tbody className="tabular divide-y divide-line">
            {data?.requests.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted">
                  No requests yet.
                </td>
              </tr>
            ) : null}
            {data?.requests.map((r) => (
              <tr key={r.id}>
                <td className="px-4 py-2.5 text-muted">{ago(r.ts)}</td>
                <td className="px-4 py-2.5">{r.address ? <Mono>{short(r.address)}</Mono> : <span className="text-muted">unauthenticated</span>}</td>
                <td className="px-4 py-2.5">
                  <Mono>
                    {r.method} {r.path}
                  </Mono>
                </td>
                <td className="px-4 py-2.5">
                  <TierBadge name={r.tier} />
                </td>
                <td className={`px-4 py-2.5 ${OUTCOME_STYLE[r.outcome] ?? ""}`}>
                  {r.outcome.replaceAll("_", " ")} <span className="text-muted">· {r.status}</span>
                  {r.reason && r.outcome !== "served" ? <div className="text-xs text-muted">{r.reason.replaceAll("_", " ")}</div> : null}
                </td>
                <td className="px-4 py-2.5 text-right">{r.paid ? usd(r.priceAtomic) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
