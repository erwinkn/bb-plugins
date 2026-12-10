import { expect, test, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Drives } from "../server/drive";
import { registerTools } from "../server/tools";
import { cli } from "../server/cli";
import { harness } from "./helpers";
test("tools and CLI registrations, worker schemas and execution guards", async () => {
  const h = harness();
  try {
    const id = await h.create(),
      w = await h.life.spawn(id, { label: "Worker", purpose: "Implement", text: "A brief" }, "lead");
    const register = vi.fn(),
      configure = vi.fn(),
      registerCli = vi.fn();
    const bb = {
      agents: { registerTool: register, configure },
      cli: { register: registerCli },
    } as unknown as BbPluginApi;
    registerTools(bb, h.actions, { indexLine: () => "" } as unknown as Drives);
    cli(bb, h.actions);
    const names = [
      "spawn",
      "message",
      "report",
      "read",
      "task",
      "question",
      "pr",
      "pr_watch",
      "pr_unwatch",
      "worker",
      "manage",
      "update",
      "batch",
    ];
    expect(register.mock.calls.map(([t]) => t.name)).toEqual(names.map((n) => "initiative_" + n));
    const tools = configure.mock.calls[0][0]({ thread: { id: w.threadId } }).tools;
    expect(
      tools.find((t: { name: string }) => t.name === "initiative_message").parameters.properties,
    ).not.toHaveProperty("work");
    expect(
      tools.find((t: { name: string }) => t.name === "initiative_pr_watch").parameters.properties,
    ).not.toHaveProperty("worker");
    await expect(h.actions.execute("manage", { action: "pause" }, h.actions.actor(w.threadId))).rejects.toThrow(
      "Coordinator",
    );
    const result = await h.actions.execute(
      "batch",
      { actions: [{ tool: "task", action: "create", title: "Ship" }, { tool: "unknown" }] },
      h.actions.actor("lead"),
    );
    expect(result).toMatchObject({ results: [{ ok: true }, { ok: false }] });
    const spawn = register.mock.calls[0][0].parameters.properties;
    for (const k of ["label", "purpose", "text"]) expect(spawn[k].description).toBeTruthy();
    const long = { label: "W", purpose: "x".repeat(601), text: "Brief", extra: 1 },
      error = /^Invalid initiative_spawn input: purpose: .*600.* \(got 601 chars\); unknown field\(s\) extra$/;
    await expect(h.actions.execute("spawn", long, h.actions.actor("lead"))).rejects.toThrow(error);
    const batched = await h.actions.execute(
      "batch",
      { actions: [{ tool: "spawn", ...long }] },
      h.actions.actor("lead"),
    );
    expect((batched as { results: { error: string }[] }).results[0].error).toMatch(
      /^Error: Invalid initiative_spawn input: purpose: /,
    );
    const cliDef = registerCli.mock.calls[0][0];
    expect(cliDef.commands.map((v: { name: string }) => v.name).sort()).toEqual(
      "list overview read create spawn message report task question pr retire-idle command describe"
        .split(" ")
        .sort(),
    );
    expect((await cliDef.run(["read", "tasks", id], {})).stdout).toContain("Ship");
  } finally {
    h.db.close();
  }
});
test("agent overview, UTF-8 read budget, scoped CLI flags and terminal commands", async () => {
  const h = harness();
  try {
    const id = await h.create();
    const register = vi.fn();
    cli({ cli: { register } } as unknown as BbPluginApi, h.actions);
    const run = register.mock.calls[0][0].run;
    expect(
      (await run(["command", JSON.stringify({ tool: "task", action: "create", title: "Ship" }), id], {})).exitCode,
    ).toBe(0);
    expect((await run(["describe", "task"], {})).stdout).toContain("reopen");
    expect((await run(["read", "tasks", '{"limit":1}'], { threadId: "lead" })).stdout).toContain("Ship");
    expect((await run(["retire-idle", "--dry-run", "--idle=2", "--limit=4"], {})).exitCode).toBe(0);
    expect(h.actions.read(id, {})).toMatchObject({
      project: { name: "Test" },
      tasks: [{ ref: "T1", title: "Ship" }],
    });
    for (let i = 0; i < 8; i++) h.life.update(id, { summary: "Update", body: "🌍".repeat(9000) }, "lead");
    const page = h.actions.read(id, { view: "updates", detailed: true });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(32768);
    expect(page).toMatchObject({
      clipped: true,
      items: expect.arrayContaining([expect.objectContaining({ ref: "U8" })]),
    });
  } finally {
    h.db.close();
  }
});
