import type { Metadata } from "next";
import Link from "next/link";
import { Card, ErrorNote, Mono, Stat, StatusBadge, TierBadge } from "@/components/ui";
import { ApiError, getJson, type Passport } from "@/lib/api";
import { ago, short, usd } from "@/lib/format";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { id } = await params;
  return { title: `${decodeURIComponent(id)} · Agent Passport` };
}

const EXPLORERS: Record<number, string> = { 56: "https://bscscan.com/tx/", 97: "https://testnet.bscscan.com/tx/" };

export default async function PassportPage({ params }: Params) {
  const { id: raw } = await params;
  const id = decodeURIComponent(raw);

  let p: Passport;
  try {
    p = await getJson<Passport>(`/api/passport/${encodeURIComponent(id)}`);
  } catch (e) {
    const err = e as ApiError;
    return (
      <div className="space-y-4">
        <Link href="/" className="text-sm text-muted hover:text-ink">
          ← Back
        </Link>
        <h1 className="text-2xl font-semibold">No passport found</h1>
        <ErrorNote>{err.message}</ErrorNote>
      </div>
    );
  }

  const score = p.reputation?.score ?? null;
  const explorer = EXPLORERS[p.asset.chainId];
  const title = p.name ? `${p.name}.ai` : short(p.address, 8);

  return (
    <div className="space-y-6">
      <Link href="/" className="text-sm text-muted hover:text-ink">
        ← Back
      </Link>

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
          <TierBadge name={p.tier.name} />
          <StatusBadge status={p.status} />
        </div>
        <p className="break-all text-sm text-muted">
          <Mono>{p.address}</Mono>
          {p.agentId ? <span> · Agent ID #{p.agentId}</span> : null}
        </p>
        {p.status !== "ok" ? (
          <p role="status" className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm">
            {p.status === "banned" ? "This provider has banned the agent." : "This provider has flagged the agent; it is served one tier lower."}
            {p.note ? <span className="text-muted"> Reason: {p.note}</span> : null}
          </p>
        ) : null}
        {!p.hasAgentId ? (
          <p className="text-sm text-muted">This address holds no Agent ID, so it is treated as anonymous.</p>
        ) : null}
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Reputation"
          value={score === null ? "Unproven" : `${score}/100`}
          hint={p.reputation ? `${p.reputation.feedbackCount} trusted review${p.reputation.feedbackCount === 1 ? "" : "s"}` : "no ERC-8004 data"}
        />
        <Stat
          label="Price per request"
          value={p.tier.priceAtomic !== undefined ? usd(p.tier.priceAtomic) : "—"}
          hint={p.tier.rateLimitPerMin ? `${p.tier.rateLimitPerMin} requests/min` : undefined}
        />
        <Stat label="Requests served" value={p.activity.requests.toLocaleString()} hint={`${p.activity.paidRequests} paid`} />
        <Stat label="Total paid" value={usd(p.activity.spentAtomic)} hint={`last seen ${ago(p.activity.lastSeen)}`} />
      </div>

      {score !== null ? (
        <Card>
          <div className="flex items-baseline justify-between text-sm">
            <h2 className="font-medium">Trust score</h2>
            <span className="tabular text-muted">{score} / 100</span>
          </div>
          <div
            className="mt-3 h-2 overflow-hidden rounded-full bg-line"
            role="meter"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={score}
            aria-label="Trust score"
          >
            <div className="h-full rounded-full bg-brand" style={{ width: `${score}%` }} />
          </div>
        </Card>
      ) : null}

      <section aria-labelledby="pay" className="space-y-3">
        <h2 id="pay" className="text-lg font-semibold">
          Recent settled payments
        </h2>
        {p.payments.length === 0 ? (
          <p className="text-sm text-muted">No payments recorded for this agent yet.</p>
        ) : (
          <Card className="overflow-x-auto p-0">
            <table className="w-full min-w-[34rem] text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-3 font-medium">When</th>
                  <th className="px-4 py-3 font-medium">Route</th>
                  <th className="px-4 py-3 font-medium">Tier</th>
                  <th className="px-4 py-3 font-medium">Amount</th>
                  <th className="px-4 py-3 font-medium">Transaction</th>
                </tr>
              </thead>
              <tbody className="tabular divide-y divide-line">
                {p.payments.map((x) => (
                  <tr key={x.txHash}>
                    <td className="px-4 py-3 text-muted">{ago(x.ts)}</td>
                    <td className="px-4 py-3">
                      <Mono>{x.path}</Mono>
                    </td>
                    <td className="px-4 py-3">
                      <TierBadge name={x.tier} />
                    </td>
                    <td className="px-4 py-3">{usd(x.amountAtomic)}</td>
                    <td className="px-4 py-3">
                      {explorer ? (
                        <a href={`${explorer}${x.txHash}`} target="_blank" rel="noreferrer noopener" className="text-brand underline">
                          <Mono>{short(x.txHash, 6)}</Mono>
                        </a>
                      ) : (
                        <Mono title={x.txHash}>{short(x.txHash, 6)}</Mono>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </section>
    </div>
  );
}
