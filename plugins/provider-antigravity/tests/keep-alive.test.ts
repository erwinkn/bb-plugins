import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { expect, it } from "vitest";

it("keeps a prompt open when agy finishes its background command in the same write as end_turn", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-wake-"));
  const source = await readFile(
    new URL("../src/agy-acp.cjs", import.meta.url),
    "utf8",
  );
  await writeFile(
    path.join(dir, "agy"),
    `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const result = id => ({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
const update = data => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: data } });
lines.on("line", line => {
  const {id, params} = JSON.parse(line);
  const messages = params.prompt[0].text === "test" ? [
    update({sessionUpdate: "tool_call", toolCallId: "cmd", name: "run_command", status: "in_progress"}),
    result(id),
    update({sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed"}),
  ] : [update({sessionUpdate: "agent_message_chunk", content: {type: "text", text: "done"}}), result(id)];
  process.stdout.write(messages.map(m => JSON.stringify(m)).join("\\n") + "\\n");
});
`,
    { mode: 0o755 },
  );
  const adapter = spawn(
    process.execPath,
    ["--input-type=commonjs", "-e", source, "--", "acp"],
    {
      env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH },
    },
  );
  const exited = once(adapter, "close");
  const deadline = setTimeout(() => adapter.kill(), 4_000);
  try {
    adapter.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "session/prompt",
        params: { sessionId: "s", prompt: [{ type: "text", text: "test" }] },
      }) + "\n",
    );
    const sequence = [];
    for await (const line of createInterface({ input: adapter.stdout })) {
      const message = JSON.parse(line);
      sequence.push(message.params?.update.sessionUpdate ?? message.id);
      if (message.id === 7) break;
    }
    expect(sequence).toEqual([
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      7,
    ]);
  } finally {
    clearTimeout(deadline);
    adapter.stdin.end();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});
