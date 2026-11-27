import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentGateClient, AgentGateError, signerFromPrivateKey } from "agentgate-client";
import { z } from "zod";
import type { McpConfig } from "./config.js";

export interface ServerDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

/** Headers the model may never set: they carry the agent's identity/payment proofs. */
const FORBIDDEN_HEADER = /^(agentgate-|payment-|x-payment|authorization$|cookie$|host$|content-length$)/i;

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

export function createServer(cfg: McpConfig, deps: ServerDeps = {}): { server: McpServer; client: AgentGateClient } {
  const client = new AgentGateClient({
    signer: signerFromPrivateKey(cfg.AGENT_PRIVATE_KEY as `0x${string}`),
    ...(cfg.AGENT_ID ? { agentId: BigInt(cfg.AGENT_ID) } : {}),
    allowedHosts: cfg.AGENTGATE_ALLOWED_HOSTS,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    policy: {
      maxPerRequestAtomic: cfg.AGENTGATE_MAX_PAYMENT_ATOMIC,
      ...(cfg.AGENTGATE_BUDGET_ATOMIC !== undefined ? { budgetAtomic: cfg.AGENTGATE_BUDGET_ATOMIC } : {}),
      budgetWindowMs: cfg.AGENTGATE_BUDGET_WINDOW_HOURS * 3_600_000,
      ...(cfg.AGENTGATE_ALLOWED_NETWORKS ? { allowedNetworks: cfg.AGENTGATE_ALLOWED_NETWORKS } : {}),
      ...(cfg.AGENTGATE_ALLOWED_PAY_TO ? { allowedPayTo: cfg.AGENTGATE_ALLOWED_PAY_TO as `0x${string}`[] } : {}),
      ...(cfg.AGENTGATE_ALLOWED_ASSETS ? { allowedAssets: cfg.AGENTGATE_ALLOWED_ASSETS as `0x${string}`[] } : {}),
    },
  });

  const server = new McpServer({ name: "agentgate", version: "0.1.0" });
  const doFetch = deps.fetch ?? fetch;

  server.registerTool(
    "agentgate_whoami",
    {
      title: "Agent identity and spending status",
      description:
        "Shows this agent's wallet address, Agent ID, the hosts it may call and how much of its payment budget is left. Call before paid requests.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      text({
        address: client.address,
        agentId: cfg.AGENT_ID ?? null,
        allowedHosts: cfg.AGENTGATE_ALLOWED_HOSTS,
        maxPaymentPerRequestAtomic: cfg.AGENTGATE_MAX_PAYMENT_ATOMIC.toString(),
        spentAtomic: client.spent().toString(),
        remainingBudgetAtomic: client.remainingBudget()?.toString() ?? "unlimited",
      }),
  );

  server.registerTool(
    "agentgate_fetch",
    {
      title: "Call an AgentGate-protected API",
      description:
        "HTTP request to an allowed host. Automatically proves the agent's Agent ID and pays x402 invoices within the configured per-request cap and budget. Returns status, tier, amount paid and the (truncated) body.",
      inputSchema: {
        url: z.string().url().describe("Absolute https URL on an allowed host"),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        headers: z.record(z.string()).optional().describe("Extra request headers (identity/payment headers are managed automatically)"),
        body: z.string().max(100_000).optional().describe("Request body (string)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ url, method, headers, body }) => {
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers ?? {})) {
        if (FORBIDDEN_HEADER.test(k)) return fail(`header "${k}" is managed by AgentGate and cannot be set`);
        clean[k] = v;
      }
      try {
        const r = await client.request(url, { method, headers: clean, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(30_000) });
        const raw = await r.response.text();
        const cap = cfg.AGENTGATE_MAX_RESPONSE_BYTES;
        const truncated = raw.length > cap;
        const out = {
          status: r.response.status,
          tier: r.tier,
          paidAtomic: r.paidAtomic.toString(),
          paymentTx: r.receipt?.success ? r.receipt.transaction : null,
          remainingBudgetAtomic: client.remainingBudget()?.toString() ?? "unlimited",
          truncated,
          body: truncated ? raw.slice(0, cap) : raw,
        };
        return r.response.ok ? text(out) : { isError: true, ...text(out) };
      } catch (err) {
        if (err instanceof AgentGateError) return fail(`${err.code}: ${err.message}`);
        return fail(`request failed: ${(err as Error).message}`);
      }
    },
  );

  if (cfg.AGENTGATE_PASSPORT_URL) {
    const base = cfg.AGENTGATE_PASSPORT_URL.replace(/\/+$/, "");
    server.registerTool(
      "agentgate_passport",
      {
        title: "Look up an Agent Passport",
        description: "Public identity, tier and reputation for an agent, by 0x address or `name.ai`.",
        inputSchema: { agent: z.string().regex(/^(0x[0-9a-fA-F]{40}|[a-z0-9-]{2,32}(\.ai)?)$/i).describe("0x address or name.ai") },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ agent }) => {
        try {
          const res = await doFetch(`${base}/api/passport/${encodeURIComponent(agent)}`, { signal: AbortSignal.timeout(15_000) });
          const data = await res.json().catch(() => ({ error: "non-JSON response" }));
          return res.ok ? text(data) : { isError: true, ...text({ status: res.status, ...(data as object) }) };
        } catch (err) {
          return fail(`passport lookup failed: ${(err as Error).message}`);
        }
      },
    );
  }

  return { server, client };
}
