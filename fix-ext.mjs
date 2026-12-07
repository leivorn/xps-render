import { readdirSync, readFileSync, writeFileSync } from "node:fs";
for (const f of readdirSync("dist")) {
  if (!/\.(js|d\.ts)$/.test(f)) continue;
  const p = "dist/" + f;
  writeFileSync(p, readFileSync(p, "utf8").replace(/(from\s+["'])(\.\/[^"']+?)(["'])/g, (m, a, b, c) => (/\.(js|json)$/.test(b) ? m : a + b + ".js" + c)));
}
