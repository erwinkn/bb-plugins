import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { input, type Lifecycle } from "./lifecycle";

type Interactions = BbPluginApi["sdk"]["threads"]["interactions"];
type Interaction = Awaited<ReturnType<Interactions["list"]>>[number];
const steer = "Routed to your Initiative coordinator. Do not ask the user directly in this thread; wait for your lead's steer or use initiative_message / initiative_report.";
const option = z.union([z.string(), z.object({ label: z.string() }).transform(o => o.label)]);
const question = z.union([
  z.object({ title: z.string().min(1), options: z.array(option).nullish() }),
  z.object({ prompt: z.string().min(1), options: z.array(option).nullish() }).transform(q => ({ title: q.prompt, options: q.options })),
]);
const questions = z.object({
  questions: z.array(question).min(1),
});
type Notice = { project_id: string; sender: string; body: string };

export function workerQuestions(bb: BbPluginApi, life: Lifecycle) {
  const { threads } = bb.sdk;
  const { interactions } = threads;
  const handling = new Set<string>(), sending = new Set<string>();
  const retry = new Set<string>();
  const db = life.store;
  const closeNotice = db.statement("update worker_question_notices set body=null where interaction_id=?");
  async function deliver(id: string) {
    if (sending.has(id)) return;
    const notice = db.statement("select * from worker_question_notices where interaction_id=? and body is not null")
      .get(id) as Notice | undefined;
    if (!notice) return;
    sending.add(id);
    try {
      const project = life.reads.project(notice.project_id);
      if (project.archived_at !== null) {
        closeNotice.run(id);
        return;
      }
      if (!project.coordinator_thread_id) throw Error("Coordinator unavailable");
      await threads.send({
        threadId: project.coordinator_thread_id, senderThreadId: notice.sender,
        mode: "queue-if-active", input: input(notice.body),
      });
      closeNotice.run(id);
      bb.log.info(`Forwarded worker question ${id} to ${project.coordinator_thread_id}`);
    } catch (e) {
      bb.log.warn(`Worker question ${id} delivery failed: ${e}`);
    } finally { sending.delete(id); }
  }
  async function roundQuestions(threadId: string, roundId: string, title: string) {
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "questions", method: "questions_round",
        input: { threadId, roundId }, outputSchema: z.object({ round: questions }),
      });
      return result.round.questions;
    } catch (e) {
      bb.log.warn(`Could not read worker question round ${roundId}: ${e}`);
      return [{ title: `${title} (Questions round ${roundId})` }];
    }
  }
  async function handle(row: Interaction) {
    const { id, threadId, payload, origin } = row;
    const native = payload.kind === "user_question";
    const round = origin?.kind === "plugin" && origin.pluginId === "questions" && origin.rendererId === "round";
    const plugin = payload.kind === "plugin" && origin?.kind === "plugin" && (
      (origin.pluginId === "provider-codex" && origin.rendererId === "async-question") ||
      (origin.pluginId === "ask-user-question" && origin.rendererId === "ask-user-question") || round
    );
    if (row.status !== "pending" || (!native && !plugin) || handling.has(id)) return;
    const member = life.member(threadId);
    if (!member?.worker || db.statement("select 1 from worker_question_notices where interaction_id=?").get(id)) return;
    handling.add(id);
    try {
      const target = { threadId, interactionId: id };
      let items: z.infer<typeof questions>["questions"];
      let dismissed = true;
      if (native) {
        items = payload.questions.map(q => ({ title: q.prompt, options: q.options?.map(o => o.label) }));
        // BB rejects cancellation for provider requests and any invented selection would be a decision.
        dismissed = payload.questions.every(q => q.allowFreeText || !q.required);
        if (dismissed) {
          const answers = payload.questions.filter(q => q.allowFreeText)
            .map(q => [q.id, { selected: [], freeText: steer }]);
          await interactions.resolve({ ...target, resolution: { kind: "user_answer", answers: Object.fromEntries(answers) } });
        }
      } else {
        const roundId = round && z.object({ roundId: z.string() }).safeParse(payload.data).data?.roundId;
        items = roundId ? await roundQuestions(threadId, roundId, payload.title)
          : questions.safeParse(payload.data).data?.questions ?? [{ title: payload.title }];
        const current = life.member(threadId);
        if (current?.projectId !== member.projectId || current.worker !== member.worker) return;
        await interactions.cancel(target);
      }
      const lead = life.reads.project(member.projectId).coordinator_thread_id;
      const duplicate = dismissed && lead && life.alreadyAsked(threadId, lead, items.map(q => q.title));
      const body = duplicate ? null : [
        `${member.worker} asked in its thread. ${dismissed ? "The worker prompt was auto-dismissed." : "The worker prompt is still pending. BB requires a fixed choice and cannot dismiss it."}`,
        ...items.map(q => "- " + q.title + (q.options?.length ? " (" + q.options.join(" / ") + ")" : "")),
        "Steer the worker with initiative_message or ask the user with initiative_question.",
      ].join("\n");
      db.statement("insert into worker_question_notices(interaction_id,project_id,sender,body) values(?,?,?,?)")
        .run(id, member.projectId, threadId, body);
      if (body) await deliver(id);
      else bb.log.info(`Dismissed ${member.worker} question ${id}; the coordinator already received it`);
    } catch (e) {
      retry.add(threadId);
      bb.log.warn(`Could not route worker question ${id} on ${threadId}: ${e}`);
    } finally { handling.delete(id); }
  }
  async function inspect(threadId: string) {
    if (!life.member(threadId)?.worker) return;
    try {
      for (const row of await interactions.list({ threadId })) await handle(row);
    } catch (e) {
      retry.add(threadId);
      bb.log.warn(`Could not inspect worker questions on ${threadId}: ${e}`);
    }
  }
  bb.events.on("interaction.pending", ({ interaction }) => handle(interaction));
  bb.events.on("experimental_thread.events", ({ thread }) => inspect(thread.id));
  // Recover prompts that were already open when the plugin loaded.
  const workers = db.statement(`select w.thread_id from workers w join projects p on p.id=w.project_id
    where w.state='active' and w.user_stopped=0 and p.archived_at is null and w.thread_id is not null`).pluck().all() as string[];
  for (const threadId of workers) retry.add(threadId);
  return async () => {
    for (const threadId of [...retry]) {
      retry.delete(threadId);
      await inspect(threadId);
    }
    const ids = db.statement("select interaction_id from worker_question_notices where body is not null").pluck().all() as string[];
    for (const id of ids) await deliver(id);
  };
}
