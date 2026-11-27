/**
 * Prints strong values for GATEWAY_SECRET and ADMIN_TOKEN (CSPRNG, 256-bit).
 *   pnpm --filter @agentgate/server gen-secrets            # print
 *   pnpm --filter @agentgate/server gen-secrets -- --write # fill them into .env (never overwrites existing values)
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const secrets = {
  GATEWAY_SECRET: randomBytes(32).toString("base64url"),
  ADMIN_TOKEN: randomBytes(32).toString("base64url"),
};

if (!process.argv.includes("--write")) {
  for (const [k, v] of Object.entries(secrets)) console.log(`${k}=${v}`);
  console.log("\nAdd these to your .env (or re-run with --write). Keep them private and stable.");
  process.exit(0);
}

const path = ".env";
let text = existsSync(path) ? readFileSync(path, "utf8") : "";
const filled: string[] = [];
for (const [k, v] of Object.entries(secrets)) {
  const re = new RegExp(`^${k}=(.*)$`, "m");
  const m = re.exec(text);
  const current = m?.[1]?.trim() ?? "";
  if (current && !/change-?me/i.test(current)) continue; // keep real values: rotating GATEWAY_SECRET kills live sessions
  text = m ? text.replace(re, `${k}=${v}`) : `${text}${text.endsWith("\n") || !text ? "" : "\n"}${k}=${v}\n`;
  filled.push(k);
}
writeFileSync(path, text, { mode: 0o600 });
console.log(filled.length ? `Wrote ${filled.join(", ")} to ${path} (mode 600).` : "Secrets already set; nothing changed.");
