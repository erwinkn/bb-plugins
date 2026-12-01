import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { expect, test } from "vitest";
const root = fileURLToPath(new URL("../", import.meta.url));
test("all plugin source, styles and tests stay under 10,000 physical lines", () => {
  const counts: Record<string, number> = {};
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", ".git", "coverage"].includes(entry.name)) scan(path);
        continue;
      }
      if (!/\.(?:[cm]?[jt]sx?|css|scss|sql)$/.test(entry.name)) continue;
      const group = relative(root, path).split("/");
      const key = group.length === 1 ? "config" : group[0];
      const text = readFileSync(path, "utf8");
      counts[key] =
        (counts[key] ?? 0) + (text.match(/\n/g)?.length ?? 0) + (text.length > 0 && !text.endsWith("\n") ? 1 : 0);
    }
  }
  scan(root);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.info("Physical LOC", counts, total);
  if (total > 9000) console.warn("Less than 1,000 lines of headroom.");
  expect(total).toBeLessThan(10000);
});
