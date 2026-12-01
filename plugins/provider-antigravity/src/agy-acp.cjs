// Runs between BB's ACP bridge and agy. Keep session/prompt unanswered while work
// from that prompt can still wake the agent. All other ACP traffic passes through.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const child = spawn("agy", process.argv.slice(1), {
  stdio: ["pipe", "pipe", "inherit"],
});
const send = (stream, message) => stream.write(JSON.stringify(message) + "\n");
const activity = new Set([
  "tool_call",
  "tool_call_update",
  "agent_message_chunk",
  "agent_thought_chunk",
  "plan",
]);
const tracked = new Set([
  "run_command",
  "invoke_subagent",
  "schedule",
  "manage_subagents",
]);
const calls = new Map();
const outstanding = new Map();
let turn;
let heldAnswer;
let idleTimer;
let deadline;
let cancelTimer;
let followUps = 0;
let cancelling = false;

function finish(response) {
  clearTimeout(idleTimer);
  clearTimeout(deadline);
  clearTimeout(cancelTimer);
  deadline = heldAnswer = turn = undefined;
  calls.clear();
  outstanding.clear();
  followUps = 0;
  cancelling = false;
  send(process.stdout, response);
}

function observe(update) {
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  )
    return;
  const id = update.toolCallId;
  const call = { ...calls.get(id), ...update };
  if (!tracked.has(call.name)) return;
  const terminal = ["completed", "failed", "cancelled"].includes(call.status);
  if (terminal) calls.delete(id);
  else calls.set(id, call);
  if (call.name === "manage_subagents") {
    if (call.status === "completed" && call.rawInput?.Action === "kill_all") {
      for (const [key, name] of outstanding)
        if (name === "invoke_subagent") outstanding.delete(key);
    }
  } else if (
    terminal &&
    (call.name === "run_command" || call.status !== "completed")
  ) {
    outstanding.delete(id);
  } else if (update.sessionUpdate === "tool_call") {
    outstanding.set(id, call.name);
  }
}

function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => finish(heldAnswer), 10 * 60_000);
}

function hold(response) {
  heldAnswer = response;
  armIdle();
  deadline ??= setTimeout(
    () => {
      if (heldAnswer) return finish(heldAnswer);
      cancelling = true;
      send(child.stdin, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: turn.sessionId },
      });
      cancelTimer = setTimeout(() => child.kill("SIGKILL"), 4_000);
    },
    2 * 60 * 60_000,
  );
}

function relay(input, output, handle) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      /* Forward diagnostics unchanged. */
    }
    if (!message || !handle(message)) output.write(line + "\n");
    if (output.writableNeedDrain) lines.pause();
  });
  output.on("drain", () => lines.resume());
  return lines;
}

relay(process.stdin, child.stdin, (message) => {
  if (message.method === "session/prompt") {
    turn = { id: message.id, sessionId: message.params.sessionId };
  } else if (
    message.method === "session/cancel" &&
    turn &&
    message.params?.sessionId === turn.sessionId
  ) {
    cancelling = true;
    if (heldAnswer) {
      finish({
        ...heldAnswer,
        result: { ...heldAnswer.result, stopReason: "cancelled" },
      });
      return true;
    }
  }
  return false;
}).on("close", () => {
  turn = heldAnswer = undefined;
  clearTimeout(idleTimer);
  clearTimeout(deadline);
  clearTimeout(cancelTimer);
  child.stdin.end();
});

relay(child.stdout, process.stdout, (message) => {
  if (!turn) return false;
  if (
    message.method === "session/update" &&
    message.params?.sessionId === turn.sessionId &&
    message.params?.update
  ) {
    const update = message.params.update;
    observe(update);
    if (heldAnswer && activity.has(update.sessionUpdate)) {
      if (followUps < 10) {
        clearTimeout(idleTimer);
        heldAnswer = undefined;
        followUps++;
        send(child.stdin, {
          jsonrpc: "2.0",
          id: turn.id,
          method: "session/prompt",
          params: {
            sessionId: turn.sessionId,
            prompt: [
              {
                type: "text",
                text: "<bb_runtime>Background work you started reported while this turn is still open in BB. Continue from it; once nothing you wait on is still running, give your final answer.</bb_runtime>",
              },
            ],
          },
        });
      } else armIdle();
    }
  } else if (!message.method && message.id === turn.id) {
    if (
      !cancelling &&
      message.result?.stopReason === "end_turn" &&
      outstanding.size
    )
      hold(message);
    else finish(message);
    return true;
  }
  return false;
});

child.stdin.on("error", (err) => {
  if (err.code !== "EPIPE") throw err;
});
child.on("error", (err) => {
  console.error(err.message);
  process.exitCode = 1;
});
child.on("close", (code) => {
  clearTimeout(idleTimer);
  clearTimeout(deadline);
  clearTimeout(cancelTimer);
  process.stdin.destroy();
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
