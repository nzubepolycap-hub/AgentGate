import { LookupForm } from "@/components/LookupForm";
import { Card, ErrorNote, TierBadge } from "@/components/ui";
import { getJson, type PublicConfig } from "@/lib/api";
import { usd } from "@/lib/format";

export const dynamic = "force-dynamic";

async function loadConfig(): Promise<{ cfg: PublicConfig | null; error: string | null }> {
  try {
    return { cfg: await getJson<PublicConfig>("/api/config/public"), error: null };
  } catch (e) {
    return { cfg: null, error: (e as Error).message };
  }
}

const STEPS = [
  { n: "1", title: "Prove identity", body: "The agent signs a short-lived challenge. We check its address holds an Agent ID." },
  { n: "2", title: "Read reputation", body: "ERC-8004 feedback from reviewers you trust sets the score. No history? Verified, unproven." },
  { n: "3", title: "Price by trust", body: "The tier sets the x402 price and rate limit. Strangers pay more. Flagged agents drop a tier." },
];

export default async function Home() {
  const { cfg, error } = await loadConfig();
  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <h1 className="max-w-2xl text-3xl font-semibold tracking-tight sm:text-4xl">
          Know which agents to serve, and what to charge them.
        </h1>
        <p className="max-w-2xl text-muted">
          AgentGate is middleware that checks an agent&apos;s Agent ID, reads its on-chain reputation, and prices every request
          with x402, so a sybil farm can&apos;t ride your free tier.
        </p>
      </section>

      <section id="lookup" className="scroll-mt-6 space-y-3">
        <h2 className="text-lg font-semibold">Look up an Agent Passport</h2>
        <LookupForm />
      </section>

      <section aria-labelledby="how" className="space-y-3">
        <h2 id="how" className="text-lg font-semibold">
          How a request is decided
        </h2>
        <ol className="grid gap-3 sm:grid-cols-3">
          {STEPS.map((s) => (
            <li key={s.n} className="rounded-xl border border-line bg-surface p-4">
              <div className="text-xs font-medium text-brand">Step {s.n}</div>
              <div className="mt-1 font-medium">{s.title}</div>
              <p className="mt-1 text-sm text-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="tiers" className="space-y-3">
        <h2 id="tiers" className="text-lg font-semibold">
          This provider&apos;s tiers
        </h2>
        {error ? (
          <ErrorNote>{error}. Start the server (see the README) and refresh.</ErrorNote>
        ) : cfg ? (
          <Card className="overflow-x-auto p-0">
            <table className="w-full min-w-[32rem] text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th className="px-4 py-3 font-medium">Tier</th>
                  <th className="px-4 py-3 font-medium">Min. reputation</th>
                  <th className="px-4 py-3 font-medium">Price / request</th>
                  <th className="px-4 py-3 font-medium">Rate limit</th>
                </tr>
              </thead>
              <tbody className="tabular divide-y divide-line">
                <tr>
                  <td className="px-4 py-3">
                    <TierBadge name="anonymous" />
                  </td>
                  <td className="px-4 py-3 text-muted">no Agent ID</td>
                  <td className="px-4 py-3">{cfg.tiers.anonymous.reject ? "Rejected" : usd(cfg.tiers.anonymous.priceAtomic)}</td>
                  <td className="px-4 py-3">{cfg.tiers.anonymous.reject ? "—" : `${cfg.tiers.anonymous.rateLimitPerMin}/min`}</td>
                </tr>
                {cfg.tiers.tiers.map((t) => (
                  <tr key={t.name}>
                    <td className="px-4 py-3">
                      <TierBadge name={t.name} />
                    </td>
                    <td className="px-4 py-3">{t.minScore === 0 ? "any (unproven)" : `${t.minScore}+`}</td>
                    <td className="px-4 py-3">{usd(t.priceAtomic)}</td>
                    <td className="px-4 py-3">{t.rateLimitPerMin}/min</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ) : null}
      </section>
    </div>
  );
}
