import type { Context, MiddlewareHandler } from "hono";
import type { AgentContext, Gateway } from "../gateway.js";

declare module "hono" {
  interface ContextVariableMap {
    agent: AgentContext;
  }
}

export interface HonoAdapterOptions {
  /** Trust `x-forwarded-for` (only behind a proxy you control). Default false. */
  trustProxy?: boolean;
  getIp?: (c: Context) => string | undefined;
}

/**
 * Hono middleware (also works on Cloudflare Workers / Bun / Deno; on Node pair it with
 * `@hono/node-server`). Access the caller with `c.get("agent")`.
 *   app.use("/api/*", agentGate(gateway));
 */
export function agentGate(gateway: Gateway, opts: HonoAdapterOptions = {}): MiddlewareHandler {
  const getIp =
    opts.getIp ??
    ((c: Context) => {
      if (opts.trustProxy) {
        const xff = c.req.header("x-forwarded-for");
        if (xff) return xff.split(",")[0]?.trim();
      }
      return (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
    });

  return async (c, next) => {
    const result = await gateway.handle({
      method: c.req.method,
      url: c.req.url,
      header: (n) => c.req.header(n),
      ip: getIp(c),
    });

    if (result.type === "respond") {
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json; charset=utf-8", ...result.headers },
      });
    }

    c.set("agent", result.agent);
    await next();

    // Hono turns downstream throws into an error response, so c.res is always set here.
    const fin = await result.finalize(c.res.status);
    const headers = new Headers(c.res.headers);
    for (const [k, v] of Object.entries(result.headers)) headers.set(k, v);
    if (fin.ok) {
      for (const [k, v] of Object.entries(fin.headers)) headers.set(k, v);
      c.res = new Response(c.res.body, { status: c.res.status, headers });
    } else {
      for (const [k, v] of Object.entries(fin.headers)) headers.set(k, v);
      headers.set("content-type", "application/json; charset=utf-8");
      headers.delete("content-length");
      c.res = new Response(JSON.stringify(fin.body), { status: fin.status, headers });
    }
  };
}
