import type Database from "better-sqlite3";
import { schema } from "./schema";

export const tables = [
  "projects",
  "tasks",
  "workers",
  "generations",
  "assignments",
  "knowledge",
  "updates",
  "project_threads",
  "project_nested_threads",
  "report_notices",
  "pr_records",
  "pr_notes",
  "pr_owners",
  "pr_states",
  "pr_watches",
  "pr_wakes",
] as const;
export type Table = (typeof tables)[number];

export class Store {
  private statements = new Map<string, Database.Statement>();
  treeRev = 0;
  constructor(
    readonly db: Database.Database,
    readonly changed: (structural: boolean) => void = () => {},
  ) {
    if (!db.readonly) db.exec(schema);
  }

  statement(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  atomic<T>(structural: boolean, update: () => T): T {
    const value = this.db.transaction(update).immediate();
    if (structural) this.treeRev++;
    this.changed(structural);
    return value;
  }

  next(project: string, table: "tasks" | "workers" | "assignments" | "knowledge" | "updates") {
    return this.statement(`SELECT coalesce(max(num),0)+1 FROM ${table} WHERE project_id=?`)
      .pluck()
      .get(project) as number;
  }
}
