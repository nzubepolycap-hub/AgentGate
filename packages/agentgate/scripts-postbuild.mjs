// tsup/esbuild strips the `node:` prefix from `node:sqlite`, which is a prefix-only builtin
// (a bare "sqlite" specifier does not resolve). Restore it and fail the build if it regresses.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dist = new URL("./dist/", import.meta.url).pathname;
let fixed = 0;
for (const f of readdirSync(dist)) {
  if (!f.endsWith(".js")) continue;
  const p = join(dist, f);
  const src = readFileSync(p, "utf8");
  const out = src.replace(/from "sqlite"/g, 'from "node:sqlite"').replace(/import\("sqlite"\)/g, 'import("node:sqlite")');
  if (out !== src) {
    writeFileSync(p, out);
    fixed++;
  }
}
const sqlite = readFileSync(join(dist, "sqlite.js"), "utf8");
if (!sqlite.includes('"node:sqlite"')) {
  console.error("postbuild: dist/sqlite.js does not import node:sqlite");
  process.exit(1);
}
console.log(`postbuild: restored node:sqlite import in ${fixed} file(s)`);
