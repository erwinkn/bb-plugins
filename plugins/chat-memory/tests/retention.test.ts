import { expect, it } from "vitest";
import { fixture } from "./fixture";

it("expires only an old archived private log and safely reuses the scope during reclamation", async () => {
  const f = fixture();
  const expired = await f.attach("initiatives", "p:worker:1", f.thread("old"));
  const shared = await f.attach("initiatives", "p", f.thread("shared"));
  const active = await f.attach("initiatives", "p:worker:2", f.thread("active"));
  const recent = await f.attach("initiatives", "p:worker:3", f.thread("recent"));
  const personal = await f.attach("chat-memory", "personal", f.thread("personal"));
  for (const id of ["personal", "old", "shared", "active", "recent"]) {
    for (let i = 0; i < 40; i++) f.turn(id, String(i));
    await f.idle(id);
    if (id !== "active") await f.archived(id);
  }
  const clock = f.store.now() + 40 * 86_400_000;
  Object.defineProperty(f.store, "now", { value: () => clock });
  f.store.handle.prepare("UPDATE trees SET updated_at = ? WHERE scope = ?").run(clock, recent);
  await f.harness.behavior.setSettings({ retentionDays: 0 });
  await f.memory.sweep(true);
  await f.memory.settled();
  expect(f.store.count(personal)).toBe(80);
  await f.harness.behavior.setSettings({ retentionDays: 30 });
  await f.memory.sweep(true);
  await f.memory.settled();
  expect(f.store.count(expired)).toBe(0);
  for (const scope of [shared, active, recent]) expect(f.store.count(scope)).toBe(80);
  const oldRows = () => f.store.handle.prepare("SELECT count(*) FROM log WHERE scope = ?").pluck().get(expired);
  expect(oldRows()).toBe(80);
  expect(f.store.reclaimExpired()).toBe(true);
  expect(oldRows()).toBe(48);
  expect(f.store.count(personal)).toBe(0);
  await f.reload();
  f.threads.get("old")!.archived = false;
  f.turn("old", "back");
  await f.idle("old");
  while (f.store.reclaimExpired()) { /* drain the fake database */ }
  expect(oldRows()).toBe(0);
  expect(f.store.handle.prepare("SELECT count(*) FROM nodes WHERE scope IN (?, ?)").pluck().get(expired, personal)).toBe(0);
  expect(f.log(expired)).toEqual(["user: back", "agent: re: back"]);
});
