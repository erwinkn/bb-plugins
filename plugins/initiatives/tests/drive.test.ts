import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Drives } from "../server/drive";

test("two saves from one base commit once and a path outside the drive is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "initiative-drive-"));
  try {
    const drives = new Drives(join(dir, "drives"));
    const first = await drives.save("p", "notes/n.md", "base", null);
    if (!("saved" in first)) throw Error("File was not created");
    const saves = await Promise.all(
      ["a", "b"].map((text) => drives.save("p", "notes/n.md", text, first.saved.version)),
    );
    expect(saves.filter((r) => "saved" in r)).toHaveLength(1);
    expect(saves.filter((r) => "conflict" in r)).toHaveLength(1);
    await writeFile(join(dir, "outside"), "outside");
    await symlink(dir, join(drives.root("p"), "link"));
    await expect(drives.read("p", "link/outside")).rejects.toThrow("outside");
    await expect(drives.save("p", "link/new.md", "x", null)).rejects.toThrow("outside");
    await drives.change("p", { kind: "move", from: "notes/n.md", to: "m.md" });
    expect((await drives.list("p")).entries.map((e) => e.path)).toContain("m.md");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
