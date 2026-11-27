#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol: all diagnostics go to stderr, and never include secrets.
try {
  const cfg = loadConfig(process.env);
  const { server, client } = createServer(cfg);
  await server.connect(new StdioServerTransport());
  console.error(`agentgate-mcp ready as ${client.address} (hosts: ${cfg.AGENTGATE_ALLOWED_HOSTS.join(", ")})`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
