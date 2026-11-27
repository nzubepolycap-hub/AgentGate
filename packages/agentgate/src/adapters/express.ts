import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AgentContext, Gateway } from "../gateway.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `agentGate()` for every request it lets through. */
      agent?: AgentContext;
    }
  }
}

export interface ExpressAdapterOptions {
  /** Override how the absolute request URL is computed (default: protocol + Host + originalUrl). */
  getUrl?: (req: Request) => string;
}

/**
 * Express middleware. One line:
 *   app.use("/api", agentGate(gateway));
 *
 * Set `app.set("trust proxy", ...)` correctly: `req.ip` feeds anonymous rate limiting.
 * Paid responses are buffered until settlement succeeds, so don't stream on priced routes.
 */
export function agentGate(gateway: Gateway, opts: ExpressAdapterOptions = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const url = opts.getUrl?.(req) ?? `${req.protocol}://${req.get("host") ?? "localhost"}${req.originalUrl}`;
      const result = await gateway.handle({
        method: req.method,
        url,
        header: (n) => {
          const v = req.headers[n.toLowerCase()];
          return Array.isArray(v) ? v[0] : v;
        },
        ip: req.ip,
      });

      if (result.type === "respond") {
        for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
        res.status(result.status).json(result.body);
        return;
      }

      req.agent = result.agent;
      for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);

      if (result.agent.priceAtomic === 0n) {
        let finalized = false;
        const done = () => {
          if (finalized) return;
          finalized = true;
          void result.finalize(res.writableFinished ? res.statusCode : 499).catch(() => {});
        };
        res.once("finish", done);
        res.once("close", done);
        next();
        return;
      }

      // Priced: hold the response until the payment settles (x402 verify -> handler -> settle).
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      const chunks: Buffer[] = [];
      let ended = false;
      const toBuf = (c: unknown, enc?: BufferEncoding) =>
        Buffer.isBuffer(c) ? c : Buffer.from(String(c), typeof enc === "string" ? enc : "utf8");

      (res as any).write = (chunk: unknown, enc?: any, cb?: any) => {
        if (chunk) chunks.push(toBuf(chunk, enc));
        (typeof enc === "function" ? enc : cb)?.();
        return true;
      };
      (res as any).end = (chunk?: unknown, enc?: any, cb?: any) => {
        if (ended) return res;
        ended = true;
        if (chunk && typeof chunk !== "function") chunks.push(toBuf(chunk, enc));
        void (async () => {
          let body = Buffer.concat(chunks);
          try {
            const fin = await result.finalize(res.statusCode);
            if (fin.ok) {
              for (const [k, v] of Object.entries(fin.headers)) res.setHeader(k, v);
            } else {
              res.statusCode = fin.status;
              res.removeHeader("content-length");
              res.removeHeader("etag");
              res.setHeader("content-type", "application/json; charset=utf-8");
              for (const [k, v] of Object.entries(fin.headers)) res.setHeader(k, v);
              body = Buffer.from(JSON.stringify(fin.body));
            }
          } catch {
            res.statusCode = 502;
            res.removeHeader("content-length");
            body = Buffer.from(JSON.stringify({ error: "settlement_error" }));
          }
          res.write = origWrite;
          res.end = origEnd;
          const last = typeof enc === "function" ? enc : cb;
          origEnd(body, last);
        })();
        return res;
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}
