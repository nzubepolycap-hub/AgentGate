"use client";

import { useState, type FormEvent } from "react";
import { ApiError, getJson } from "@/lib/api";
import { Card, ErrorNote } from "@/components/ui";
import { AgentsTab } from "./AgentsTab";
import { OverviewTab } from "./OverviewTab";
import { RequestsTab } from "./RequestsTab";
import { TiersTab } from "./TiersTab";
import { useAdmin } from "./useAdmin";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "agents", label: "Agents" },
  { id: "requests", label: "Requests" },
  { id: "tiers", label: "Tier rules" },
] as const;
type TabId = (typeof TABS)[number]["id"];

function SignIn({ onToken }: { onToken: (t: string) => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await getJson("/api/admin/overview?hours=1", { token: value.trim() });
      onToken(value.trim());
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? "That admin token was not accepted." : (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mx-auto max-w-md space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Provider console</h1>
        <p className="mt-1 text-sm text-muted">Enter the ADMIN_TOKEN configured on your AgentGate server. It is kept in this tab only.</p>
      </div>
      <form onSubmit={submit} className="space-y-3">
        <label htmlFor="admin-token" className="block text-sm font-medium">
          Admin token
        </label>
        <input
          id="admin-token"
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="w-full rounded-lg border border-line bg-bg px-3.5 py-2.5 font-mono text-sm"
        />
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <button
          type="submit"
          disabled={busy || value.trim().length === 0}
          className="w-full rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Checking…" : "Sign in"}
        </button>
      </form>
    </Card>
  );
}

export function Console() {
  const admin = useAdmin();
  const [tab, setTab] = useState<TabId>("overview");

  if (!admin.ready) return null;
  if (!admin.token) return <SignIn onToken={admin.setToken} />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Provider console</h1>
        <button onClick={() => admin.setToken(null)} className="text-sm text-muted hover:text-ink">
          Sign out
        </button>
      </div>

      <div role="tablist" aria-label="Console sections" className="flex gap-1 overflow-x-auto border-b border-line">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            onClick={() => setTab(t.id)}
            className={`whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium ${
              tab === t.id ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "overview" && <OverviewTab call={admin.call} />}
        {tab === "agents" && <AgentsTab call={admin.call} />}
        {tab === "requests" && <RequestsTab call={admin.call} />}
        {tab === "tiers" && <TiersTab call={admin.call} />}
      </div>
    </div>
  );
}

export type AdminCall = ReturnType<typeof useAdmin>["call"];
