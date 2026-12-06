import type { Lifecycle } from "./lifecycle";

// agents.configure is synchronous and only receives its own plugin's metadata.
// Publish active membership to Questions so it also recognizes workers without a BB parent.
export function syncQuestionTools(life: Lifecycle) {
  const db = life.store;
  const changes = db.statement(`with active as (
    select distinct w.thread_id from workers w join projects p on p.id=w.project_id
    where w.state='active' and w.user_stopped=0 and p.archived_at is null and w.thread_id is not null
  )
  select thread_id from active where thread_id not in (select thread_id from question_tool_roles where published=1)
  union select thread_id from question_tool_roles where thread_id not in (select thread_id from active)`).pluck();
  let syncing: Promise<void> | undefined, dirty = false;
  async function flush() {
    do {
      dirty = false;
      for (const id of changes.all() as string[]) {
        const worker = !!life.member(id)?.worker;
        try {
          // Remember a possibly-applied write across reload, even if BB never acknowledges it.
          if (worker) db.statement("insert or ignore into question_tool_roles(thread_id) values(?)").run(id);
          await life.sdk.threads.updatePluginMetadata({
            threadId: id, pluginId: "questions",
            ...(worker ? { set: { initiativeWorker: true } } : { remove: ["initiativeWorker"] }),
          });
          if (worker) db.statement("update question_tool_roles set published=1 where thread_id=?").run(id);
          else db.statement("delete from question_tool_roles where thread_id=?").run(id);
        } catch (e) {
          if (!worker && /404|thread not found/i.test(String(e)))
            db.statement("delete from question_tool_roles where thread_id=?").run(id);
          else life.warn(`Could not update Questions tools for ${id}: ${e}`);
        }
      }
    } while (dirty);
  }
  return () => {
    dirty = true;
    return syncing ??= flush().finally(() => { syncing = undefined; });
  };
}
