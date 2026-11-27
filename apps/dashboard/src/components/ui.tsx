import type { ReactNode } from "react";
import type { AgentStatus } from "@/lib/api";

const TIER_STYLES: Record<string, string> = {
  anonymous: "border-line text-muted",
  verified: "border-ok/40 text-ok",
  trusted: "border-brand/50 text-brand",
  elite: "border-elite/50 text-elite",
  banned: "border-bad/50 text-bad",
};

export function TierBadge({ name }: { name: string }) {
  const style = TIER_STYLES[name.toLowerCase()] ?? "border-line text-ink";
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${style}`}>{name}</span>
  );
}

export function StatusBadge({ status }: { status: AgentStatus }) {
  const map: Record<AgentStatus, { label: string; cls: string }> = {
    ok: { label: "In good standing", cls: "border-ok/40 text-ok" },
    flagged: { label: "Flagged", cls: "border-warn/50 text-warn" },
    banned: { label: "Banned", cls: "border-bad/50 text-bad" },
  };
  const { label, cls } = map[status];
  return <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${cls}`}>{label}</span>;
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl border border-line bg-surface p-5 ${className}`}>{children}</section>;
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className="tabular mt-1 text-2xl font-semibold">{value}</div>
      {hint ? <div className="mt-0.5 text-xs text-muted">{hint}</div> : null}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-lg border border-bad/40 bg-bad/10 px-4 py-3 text-sm text-bad">
      {children}
    </div>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span title={title} className="font-mono text-[0.8125rem]">
      {children}
    </span>
  );
}
