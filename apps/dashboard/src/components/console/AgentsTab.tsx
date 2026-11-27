"use client";

import Link from "next/link";
import { useState } from "react";
import type { AgentRow, AgentStatus } from "@/lib/api";
import { ago, short, usd } from "@/lib/format";
import { Card, ErrorNote, Mono, StatusBadge, TierBadge } from "@/components/ui";
import type { AdminCall } from "./Console";
import { usePolling } from "./useAdmin";

const FILTERS: { id: "" | AgentStatus; label: string }[] = [
  { id: "", label: "All" },
  { id: "ok", label: "Good standing" },
  { id: "flagged", label: "Flagged" },
  { id: "banned", label: "Banned" },
];

export function AgentsTab({ call }: { call: AdminCall }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<"" | AgentStatus>("");
  const [note, setNote] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  const qs = new URLSearchParams();
  if (q.trim()) qs.set("q", q.trim());
  if (status) qs.set("status", status);
  const { data, error, refresh } = usePolling(() => call<{ agents: AgentRow[] }>(`/api/admin/agents?${qs}`), 5000, [q, status, call]);

  async function setAgentStatus(a: AgentRow, next: AgentStatus) {
    setPending(a.address);
    setActionError(null);
    try {
      await call(`/api/admin/agents/${a.address}/status`, {
        method: "PUT",
        body: JSON.stringify({ status: next, note: next === "ok" ? null : note.trim() || null }),
      });
      await refresh();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1">
          <label htmlFor="agent-search" className="mb-1 block text-xs text-muted">
            Search name, address or Agent ID
          </label>
          <input
            id="agent-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label htmlFor="agent-status" className="mb-1 block text-xs text-muted">
            Status
          </label>
          <select
            id="agent-status"
            value={status}
            onChange={(e) => setStatus(e.target.value as "" | AgentStatus)}
            className="rounded-lg border border-line bg-surface px-3 py-2 text-sm"
          >
            {FILTERS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex-1">
          <label htmlFor="agent-note" className="mb-1 block text-xs text-muted">
            Reason for flag / ban (optional)
          </label>
          <input
            id="agent-note"
            value={note}
            maxLength={280}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm"
          />
        </div>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {actionError ? <ErrorNote>{actionError}</ErrorNote> : null}

      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[46rem] text-left text-sm">
          <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
            <tr>
              <th className="px-4 py-3 font-medium">Agent</th>
              <th className="px-4 py-3 font-medium">Tier</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 text-right font-medium">Requests</th>
              <th className="px-4 py-3 text-right font-medium">Paid</th>
              <th className="px-4 py-3 font-medium">Last seen</th>
              <th className="px-4 py-3 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="tabular divide-y divide-line">
            {data?.agents.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-muted">
                  No agents match. Agents appear after their first request.
                </td>
              </tr>
            ) : null}
            {data?.agents.map((a) => (
              <tr key={a.address}>
                <td className="px-4 py-3">
                  <Link href={`/agent/${a.address}`} className="font-medium hover:text-brand">
                    {a.name ? `${a.name}.ai` : <Mono>{short(a.address)}</Mono>}
                  </Link>
                  {a.note ? <div className="text-xs text-muted">{a.note}</div> : null}
                </td>
                <td className="px-4 py-3">{a.lastTier ? <TierBadge name={a.lastTier} /> : <span className="text-muted">—</span>}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={a.status} />
                </td>
                <td className="px-4 py-3 text-right">{a.requestCount.toLocaleString()}</td>
                <td className="px-4 py-3 text-right">{usd(a.spendAtomic)}</td>
                <td className="px-4 py-3 text-muted">{ago(a.lastSeen)}</td>
                <td className="px-4 py-3">
                  <div className="flex justify-end gap-2">
                    {a.status !== "flagged" && a.status !== "banned" ? (
                      <ActionButton disabled={pending === a.address} onClick={() => setAgentStatus(a, "flagged")}>
                        Flag
                      </ActionButton>
                    ) : null}
                    {a.status !== "banned" ? (
                      <ActionButton danger disabled={pending === a.address} onClick={() => setAgentStatus(a, "banned")}>
                        Ban
                      </ActionButton>
                    ) : null}
                    {a.status !== "ok" ? (
                      <ActionButton disabled={pending === a.address} onClick={() => setAgentStatus(a, "ok")}>
                        Restore
                      </ActionButton>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function ActionButton({ children, onClick, disabled, danger }: { children: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50 ${
        danger ? "border-bad/50 text-bad hover:bg-bad/10" : "border-line hover:bg-line/40"
      }`}
    >
      {children}
    </button>
  );
}
