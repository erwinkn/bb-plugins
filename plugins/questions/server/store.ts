// SQLite persistence for rounds, drafts, submissions, and summaries. Every
// row is scoped by thread id; callers pass the thread they resolved from
// context so a client can never read or write another thread's data.
import type Database from "better-sqlite3";
import {
  type Answer,
  type AnswerState,
  type HeaderState,
  type Round,
  type Submission,
  type SubmissionState,
  type Summary,
  answerSchema,
  answersEqual,
  questionSchema,
} from "../lib/model";

export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS rounds (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    mode TEXT NOT NULL,
    intro TEXT,
    questions_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS rounds_thread ON rounds(thread_id, number)`,
  `CREATE TABLE IF NOT EXISTS answers (
    question_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    draft_json TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    submitted_json TEXT,
    submitted_at INTEGER,
    submission_id TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS answers_thread ON answers(thread_id)`,
  `CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    question_ids_json TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    error TEXT,
    retry_of TEXT,
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS submissions_thread ON submissions(thread_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS summaries (
    thread_id TEXT PRIMARY KEY,
    markdown TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `UPDATE rounds SET mode = 'panel' WHERE mode = 'notebook'`,
  `ALTER TABLE submissions ADD COLUMN queued_message_id TEXT`,
  `CREATE TABLE IF NOT EXISTS open_holds (
    thread_id TEXT PRIMARY KEY,
    round_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS answers_thread_round ON answers(thread_id, round_id)`,
  `CREATE TABLE IF NOT EXISTS child_question_notices (
    interaction_id TEXT PRIMARY KEY,
    parent_thread_id TEXT NOT NULL,
    child_thread_id TEXT NOT NULL,
    body TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS child_question_notices_parent ON child_question_notices(parent_thread_id)`,
];

interface RoundRow {
  id: string;
  thread_id: string;
  project_id: string;
  number: number;
  mode: string;
  intro: string | null;
  questions_json: string;
  created_at: number;
}
interface AnswerRow {
  question_id: string;
  thread_id: string;
  round_id: string;
  draft_json: string | null;
  version: number;
  submitted_json: string | null;
  submitted_at: number | null;
  submission_id: string | null;
}
interface SubmissionRow {
  id: string;
  thread_id: string;
  state: string;
  question_ids_json: string;
  snapshot_json: string;
  error: string | null;
  created_at: number;
  settled_at: number | null;
  queued_message_id: string | null;
}

export class StoredDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoredDataError";
  }
}

function parseAnswer(json: string | null, where: string): Answer | null {
  if (json === null) return null;
  const parsed = answerSchema.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new StoredDataError(`Stored answer for ${where} is not readable: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  return parsed.data;
}

function rowToRound(row: RoundRow): Round {
  if (row.mode !== "inline" && row.mode !== "panel") throw new StoredDataError(`Stored round ${row.id} has an invalid display mode.`);
  const parsedQuestions = questionSchema.array().safeParse(JSON.parse(row.questions_json));
  if (!parsedQuestions.success) {
    throw new StoredDataError(`Stored questions for round ${row.id} are not readable.`);
  }
  const questions = parsedQuestions.data;
  return {
    id: row.id,
    threadId: row.thread_id,
    number: row.number,
    mode: row.mode,
    intro: row.intro,
    questions,
    createdAt: row.created_at,
  };
}

function rowToAnswer(row: AnswerRow): AnswerState {
  return {
    questionId: row.question_id,
    roundId: row.round_id,
    draft: parseAnswer(row.draft_json, `question ${row.question_id} (draft)`),
    version: row.version,
    submitted: parseAnswer(row.submitted_json, `question ${row.question_id} (submitted)`),
    submittedAt: row.submitted_at,
    submissionId: row.submission_id,
  };
}

function rowToSubmission(row: SubmissionRow): Submission {
  const snapshotRaw = JSON.parse(row.snapshot_json) as Record<string, unknown>;
  const snapshot: Record<string, Answer> = {};
  for (const [id, value] of Object.entries(snapshotRaw)) {
    const parsed = answerSchema.safeParse(value);
    if (!parsed.success) {
      throw new StoredDataError(`Stored submission ${row.id} has an unreadable answer for ${id}.`);
    }
    snapshot[id] = parsed.data;
  }
  return {
    id: row.id,
    threadId: row.thread_id,
    state: row.state as SubmissionState,
    questionIds: JSON.parse(row.question_ids_json) as string[],
    snapshot,
    error: row.error,
    createdAt: row.created_at,
    settledAt: row.settled_at,
    queuedMessageId: row.queued_message_id,
  };
}

export type SaveDraftResult =
  | { outcome: "saved"; state: AnswerState }
  | { outcome: "conflict"; state: AnswerState };

export class QuestionsStore {
  constructor(private readonly db: Database.Database) {}

  deleteThread(threadId: string): void {
    this.db.transaction(() => {
      for (const table of ["answers", "submissions", "rounds", "summaries", "open_holds"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId);
      }
      this.db.prepare("UPDATE child_question_notices SET body = NULL WHERE parent_thread_id = ? AND body IS NOT NULL").run(threadId);
      this.db.prepare("DELETE FROM child_question_notices WHERE child_thread_id = ?").run(threadId);
    })();
  }

  /** Insert a round with the next number for its thread. */
  createRound(input: {
    id: string;
    threadId: string;
    projectId: string;
    mode: Round["mode"];
    intro: string | null;
    questions: Round["questions"];
    createdAt: number;
  }): Round {
    const insert = this.db.transaction(() => {
      const row = this.db
        .prepare<[string], { next: number }>(
          "SELECT COALESCE(MAX(number), 0) + 1 AS next FROM rounds WHERE thread_id = ?",
        )
        .get(input.threadId);
      const number = row?.next ?? 1;
      this.db
        .prepare(
          `INSERT INTO rounds (id, thread_id, project_id, number, mode, intro, questions_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.threadId,
          input.projectId,
          number,
          input.mode,
          input.intro,
          JSON.stringify(input.questions),
          input.createdAt,
        );
      return number;
    });
    const number = insert();
    return {
      id: input.id,
      threadId: input.threadId,
      number,
      mode: input.mode,
      intro: input.intro,
      questions: input.questions,
      createdAt: input.createdAt,
    };
  }

  listRounds(threadId: string): Round[] {
    const rows = this.db
      .prepare<[string], RoundRow>("SELECT * FROM rounds WHERE thread_id = ? ORDER BY number ASC")
      .all(threadId);
    return rows.map(rowToRound);
  }

  getRound(threadId: string, roundId: string): Round | null {
    const row = this.db
      .prepare<[string, string], RoundRow>("SELECT * FROM rounds WHERE id = ? AND thread_id = ?")
      .get(roundId, threadId);
    return row ? rowToRound(row) : null;
  }

  /** Two scoped reads, with no historical rounds, summary, or outbox decoding. */
  headerRound(threadId: string, roundId: string): HeaderState["round"] {
    const row = this.db
      .prepare<[string, string], Pick<RoundRow, "mode" | "questions_json">>(
        "SELECT mode, questions_json FROM rounds WHERE id = ? AND thread_id = ?",
      )
      .get(roundId, threadId);
    if (!row) return null;
    if (row.mode !== "inline" && row.mode !== "panel") throw new StoredDataError(`Stored round ${roundId} has an invalid display mode.`);
    const questions = questionSchema.array().safeParse(JSON.parse(row.questions_json));
    if (!questions.success) throw new StoredDataError(`Stored questions for round ${roundId} are not readable.`);
    const rows = this.db
      .prepare<[string, string], Pick<AnswerRow, "question_id" | "draft_json" | "submitted_json">>(
        "SELECT question_id, draft_json, submitted_json FROM answers WHERE thread_id = ? AND round_id = ?",
      )
      .all(threadId, roundId);
    const done = new Set(rows.filter((answer) => {
      if (answer.submitted_json === null) return false;
      // Use the same normalized equality as answerStatus. A changed draft
      // reopens the count even when an older answer has been submitted.
      return answersEqual(
        parseAnswer(answer.draft_json, `question ${answer.question_id} (draft)`),
        parseAnswer(answer.submitted_json, `question ${answer.question_id} (submitted)`),
      );
    }).map((answer) => answer.question_id));
    return {
      id: roundId,
      mode: row.mode,
      open: questions.data.filter((question) => !done.has(question.id)).length,
      total: questions.data.length,
    };
  }

  roundProjectId(roundId: string): string | null {
    const row = this.db
      .prepare<[string], { project_id: string }>("SELECT project_id FROM rounds WHERE id = ?")
      .get(roundId);
    return row ? row.project_id : null;
  }

  listAnswers(threadId: string): AnswerState[] {
    const rows = this.db
      .prepare<[string], AnswerRow>("SELECT * FROM answers WHERE thread_id = ?")
      .all(threadId);
    return rows.map(rowToAnswer);
  }

  getAnswer(threadId: string, questionId: string): AnswerState | null {
    const row = this.db
      .prepare<[string, string], AnswerRow>(
        "SELECT * FROM answers WHERE question_id = ? AND thread_id = ?",
      )
      .get(questionId, threadId);
    return row ? rowToAnswer(row) : null;
  }

  /**
   * Compare-and-swap draft write. `expectedVersion` must equal the stored
   * version (0 when no row exists yet); otherwise the caller receives the
   * server copy and nothing changes.
   */
  saveDraft(input: {
    threadId: string;
    roundId: string;
    questionId: string;
    draft: Answer;
    expectedVersion: number;
    now: number;
  }): SaveDraftResult {
    const write = this.db.transaction((): SaveDraftResult => {
      const current = this.getAnswer(input.threadId, input.questionId);
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        return {
          outcome: "conflict",
          state: current ?? {
            questionId: input.questionId,
            roundId: input.roundId,
            draft: null,
            version: 0,
            submitted: null,
            submittedAt: null,
            submissionId: null,
          },
        };
      }
      const nextVersion = currentVersion + 1;
      const draftJson = JSON.stringify(input.draft);
      if (current === null) {
        this.db
          .prepare(
            `INSERT INTO answers (question_id, thread_id, round_id, draft_json, version, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(input.questionId, input.threadId, input.roundId, draftJson, nextVersion, input.now);
      } else {
        this.db
          .prepare(
            `UPDATE answers SET draft_json = ?, version = ?, updated_at = ?
             WHERE question_id = ? AND thread_id = ?`,
          )
          .run(draftJson, nextVersion, input.now, input.questionId, input.threadId);
      }
      const state = this.getAnswer(input.threadId, input.questionId);
      if (state === null) throw new Error("draft row vanished during save");
      return { outcome: "saved", state };
    });
    return write();
  }

  /** Question ids covered by submissions that are still in flight. */
  inFlightQuestionIds(threadId: string): Set<string> {
    const rows = this.db
      .prepare<[string], { question_ids_json: string }>(
        "SELECT question_ids_json FROM submissions WHERE thread_id = ? AND state = 'pending'",
      )
      .all(threadId);
    const ids = new Set<string>();
    for (const row of rows) {
      for (const id of JSON.parse(row.question_ids_json) as string[]) ids.add(id);
    }
    return ids;
  }

  /**
   * Insert the frozen snapshot before any send happens. Runs inside a
   * transaction together with the CAS checks the service performs.
   */
  createSubmission(input: {
    id: string;
    threadId: string;
    questionIds: string[];
    snapshot: Record<string, Answer>;
    createdAt: number;
  }): Submission {
    this.db
      .prepare(
        `INSERT INTO submissions (id, thread_id, state, question_ids_json, snapshot_json, error, created_at, settled_at)
         VALUES (?, ?, 'pending', ?, ?, NULL, ?, NULL)`,
      )
      .run(
        input.id,
        input.threadId,
        JSON.stringify(input.questionIds),
        JSON.stringify(input.snapshot),
        input.createdAt,
      );
    const submission = this.getSubmission(input.threadId, input.id);
    if (submission === null) throw new Error("submission row vanished during insert");
    return submission;
  }

  getSubmission(threadId: string, submissionId: string): Submission | null {
    const row = this.db
      .prepare<[string, string], SubmissionRow>(
        "SELECT * FROM submissions WHERE id = ? AND thread_id = ?",
      )
      .get(submissionId, threadId);
    return row ? rowToSubmission(row) : null;
  }

  listSubmissions(threadId: string, limit: number): Submission[] {
    const rows = this.db
      .prepare<[string, number], SubmissionRow>(
        `SELECT * FROM submissions s WHERE thread_id = ? AND (
          rowid IN (SELECT rowid FROM submissions WHERE thread_id = s.thread_id ORDER BY created_at DESC, rowid DESC LIMIT ?)
          OR (state IN ('pending', 'uncertain', 'failed', 'cancelled') AND EXISTS (
            SELECT 1 FROM json_each(s.question_ids_json) old_question
            WHERE NOT EXISTS (
              SELECT 1 FROM submissions newer, json_each(newer.question_ids_json) new_question
              WHERE newer.thread_id = s.thread_id AND newer.rowid > s.rowid
                AND new_question.value = old_question.value
            )
          ))
        ) ORDER BY created_at DESC, rowid DESC`,
      )
      .all(threadId, limit);
    return rows.map(rowToSubmission);
  }

  /** Delivery succeeded: freeze the snapshot as the submitted answer. */
  settleDelivered(input: {
    threadId: string;
    submission: Submission;
    state: "sent" | "queued";
    /** The round this submission completes; its open hold, if any, ends. */
    roundId: string;
    /** BB's queued row id when `state` is queued, so a later cancellation can be matched. */
    queuedMessageId?: string | null;
    settledAt: number;
  }): void {
    const settle = this.db.transaction(() => {
      this.db
        .prepare("UPDATE submissions SET state = ?, error = NULL, settled_at = ?, queued_message_id = ? WHERE id = ? AND thread_id = ?")
        .run(input.state, input.settledAt, input.queuedMessageId ?? null, input.submission.id, input.threadId);
      this.db
        .prepare("DELETE FROM open_holds WHERE thread_id = ? AND round_id = ?")
        .run(input.threadId, input.roundId);
      for (const questionId of input.submission.questionIds) {
        const answer = input.submission.snapshot[questionId];
        if (!answer) continue;
        // A skipped optional question still has a submitted, empty answer.
        this.db.prepare(`INSERT OR IGNORE INTO answers
          (question_id, thread_id, round_id, draft_json, version, updated_at)
          SELECT ?, ?, id, ?, 0, ? FROM rounds WHERE thread_id = ?
          AND EXISTS (SELECT 1 FROM json_each(questions_json) WHERE json_extract(value, '$.id') = ?)`)
          .run(questionId, input.threadId, JSON.stringify(answer), input.settledAt, input.threadId, questionId);
        this.db
          .prepare(
            `UPDATE answers SET draft_json = COALESCE(draft_json, ?), submitted_json = ?, submitted_at = ?, submission_id = ?, updated_at = ?
             WHERE question_id = ? AND thread_id = ?`,
          )
          .run(
            JSON.stringify(answer),
            JSON.stringify(answer),
            input.settledAt,
            input.submission.id,
            input.settledAt,
            questionId,
            input.threadId,
          );
      }
    });
    settle();
  }

  /** Delivery failed or is unknown: keep drafts, record the outcome. */
  settleUndelivered(input: {
    threadId: string;
    submissionId: string;
    state: "failed" | "uncertain";
    error: string;
    settledAt: number;
  }): void {
    this.db
      .prepare("UPDATE submissions SET state = ?, error = ?, settled_at = ? WHERE id = ? AND thread_id = ?")
      .run(input.state, input.error, input.settledAt, input.submissionId, input.threadId);
  }

  /**
   * The user removed the queued message before the agent received it. The
   * submission becomes cancelled with its frozen snapshot intact, and its
   * answers stop counting as submitted unless a newer submission already
   * re-sent them. Nothing is re-sent here.
   */
  cancelQueued(threadId: string, queuedMessageId: string, now: number): Submission | null {
    return this.db.transaction((): Submission | null => {
      const row = this.db
        .prepare<[string, string], SubmissionRow>(
          "SELECT * FROM submissions WHERE thread_id = ? AND queued_message_id = ? AND state = 'queued'",
        )
        .get(threadId, queuedMessageId);
      if (!row) return null;
      this.db
        .prepare("UPDATE submissions SET state = 'cancelled', error = ?, settled_at = ? WHERE id = ?")
        .run("The queued message was removed before the agent received it.", now, row.id);
      this.db
        .prepare(
          `UPDATE answers SET submitted_json = NULL, submitted_at = NULL, submission_id = NULL, updated_at = ?
           WHERE thread_id = ? AND submission_id = ?`,
        )
        .run(now, threadId, row.id);
      return this.getSubmission(threadId, row.id);
    })();
  }

  // Open holds record which round's prompt is open, so an unarchive can
  // reopen that prompt only — never a fresh prompt for every round that
  // still has unsubmitted answers. A thread holds at most one prompt.

  getOpenHoldRound(threadId: string): string | null {
    const row = this.db
      .prepare<[string], { round_id: string }>("SELECT round_id FROM open_holds WHERE thread_id = ?")
      .get(threadId);
    return row?.round_id ?? null;
  }

  setOpenHold(threadId: string, roundId: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO open_holds (thread_id, round_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET round_id = excluded.round_id, created_at = excluded.created_at`,
      )
      .run(threadId, roundId, now);
  }

  /** Without a round id, drops whatever hold the thread has. */
  clearOpenHold(threadId: string, roundId?: string): void {
    if (roundId === undefined) {
      this.db.prepare("DELETE FROM open_holds WHERE thread_id = ?").run(threadId);
    } else {
      this.db.prepare("DELETE FROM open_holds WHERE thread_id = ? AND round_id = ?").run(threadId, roundId);
    }
  }

  /** Attachments frozen in any submission of this question, in case the draft dropped them since. */
  submissionAttachments(threadId: string, questionId: string): Answer["attachments"] {
    const rows = this.db
      .prepare<[string, string], { snapshot_json: string }>(
        `SELECT snapshot_json FROM submissions WHERE thread_id = ?
         AND EXISTS (SELECT 1 FROM json_each(question_ids_json) WHERE value = ?)`,
      )
      .all(threadId, questionId);
    const attachments: Answer["attachments"] = [];
    for (const row of rows) {
      const parsed = answerSchema.safeParse((JSON.parse(row.snapshot_json) as Record<string, unknown>)[questionId]);
      if (parsed.success) attachments.push(...parsed.data.attachments);
    }
    return attachments;
  }

  /**
   * A row still pending after a reload or crash has an unknown outcome. It
   * becomes uncertain so the user decides; it is never re-sent automatically.
   */
  markStalePendingUncertain(now: number): number {
    const result = this.db
      .prepare(
        `UPDATE submissions SET state = 'uncertain', settled_at = ?,
           error = 'The server restarted before delivery was confirmed.'
         WHERE state = 'pending'`,
      )
      .run(now);
    return result.changes;
  }

  // Summaries moved to thread plugin metadata. The `summaries` table is the
  // read-only migration source: it is consulted only when metadata has no
  // summary, and a row is deleted once its thread's summary lives in
  // metadata (write-through or backfill).

  getLegacySummary(threadId: string): Summary | null {
    const row = this.db
      .prepare<[string], { markdown: string; updated_at: number }>(
        "SELECT markdown, updated_at FROM summaries WHERE thread_id = ?",
      )
      .get(threadId);
    return row ? { markdown: row.markdown, updatedAt: row.updated_at } : null;
  }

  listLegacySummaries(): Array<Summary & { threadId: string }> {
    return this.db
      .prepare<[], { thread_id: string; markdown: string; updated_at: number }>(
        "SELECT thread_id, markdown, updated_at FROM summaries ORDER BY updated_at ASC",
      )
      .all()
      .map((row) => ({ threadId: row.thread_id, markdown: row.markdown, updatedAt: row.updated_at }));
  }

  /** Only tests and the pre-metadata plugin write this table. */
  setLegacySummary(threadId: string, markdown: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO summaries (thread_id, markdown, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at`,
      )
      .run(threadId, markdown, now);
  }

  deleteLegacySummary(threadId: string): boolean {
    return this.db.prepare("DELETE FROM summaries WHERE thread_id = ?").run(threadId).changes > 0;
  }

  /** Runs `work` in one SQLite transaction. */
  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  /**
   * Per-thread open question summaries derived directly from `rounds` and
   * `answers`. Filters completed historical rounds in SQL before checking
   * normalized answer equality in TypeScript.
   */
  listOpenThreadSummaries(): OpenThreadSummary[] {
    const candidateRounds = this.db
      .prepare<[], RoundRow>(
        `SELECT r.* FROM rounds r
         WHERE EXISTS (
           SELECT 1 FROM json_each(r.questions_json) q
           LEFT JOIN answers a
             ON a.question_id = json_extract(q.value, '$.id')
            AND a.thread_id = r.thread_id
           WHERE a.submitted_json IS NULL
              OR a.draft_json IS NOT a.submitted_json
         )
         ORDER BY r.created_at DESC, r.number DESC`,
      )
      .all();
    if (candidateRounds.length === 0) return [];

    const byThread = new Map<string, { projectId: string; rounds: Round[] }>();
    for (const row of candidateRounds) {
      let round: Round;
      try {
        round = rowToRound(row);
      } catch {
        continue;
      }
      const existing = byThread.get(row.thread_id);
      if (existing) existing.rounds.push(round);
      else byThread.set(row.thread_id, { projectId: row.project_id, rounds: [round] });
    }

    const summaries: OpenThreadSummary[] = [];
    for (const [threadId, entry] of byThread) {
      const answerMap = new Map<string, AnswerState>();
      const rawAnswers = this.db
        .prepare<[string], AnswerRow>("SELECT * FROM answers WHERE thread_id = ?")
        .all(threadId);
      for (const raw of rawAnswers) {
        try {
          const parsed = rowToAnswer(raw);
          answerMap.set(parsed.questionId, parsed);
        } catch {
          // Treat an unreadable answer row as unanswered rather than failing the whole inbox.
        }
      }

      let unansweredCount = 0;
      let totalOpenCount = 0;
      let latestAt = 0;
      const previewQuestions: string[] = [];

      // Rounds are ordered newest first so previews show the most recent questions.
      for (const round of entry.rounds) {
        const openQuestions = round.questions.filter((q) => {
          const state = answerMap.get(q.id);
          if (!state || state.submitted === null) return true;
          return !answersEqual(state.draft, state.submitted);
        });
        if (openQuestions.length === 0) continue;
        unansweredCount += openQuestions.length;
        totalOpenCount += round.questions.length;
        if (round.createdAt > latestAt) latestAt = round.createdAt;
        for (const q of openQuestions) {
          if (previewQuestions.length < 3) previewQuestions.push(q.title);
        }
      }

      if (unansweredCount > 0) {
        summaries.push({
          threadId,
          projectId: entry.projectId,
          unansweredCount,
          totalOpenCount,
          latestAt,
          previewQuestions,
        });
      }
    }
    return summaries;
  }

  // Child-thread question forwarding notices --------------------------------

  hasChildQuestionNotice(interactionId: string): boolean {
    return (
      this.db
        .prepare<[string], { one: number }>(
          "SELECT 1 AS one FROM child_question_notices WHERE interaction_id = ?",
        )
        .get(interactionId) !== undefined
    );
  }

  insertChildQuestionNotice(notice: {
    interactionId: string;
    parentThreadId: string;
    childThreadId: string;
    body: string | null;
    createdAt: number;
  }): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO child_question_notices
             (interaction_id, parent_thread_id, child_thread_id, body, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          notice.interactionId,
          notice.parentThreadId,
          notice.childThreadId,
          notice.body,
          notice.createdAt,
        ).changes > 0
    );
  }

  getPendingChildQuestionNotice(interactionId: string): ChildQuestionNotice | null {
    const row = this.db
      .prepare<
        [string],
        {
          interaction_id: string;
          parent_thread_id: string;
          child_thread_id: string;
          body: string;
          created_at: number;
        }
      >(
        `SELECT interaction_id, parent_thread_id, child_thread_id, body, created_at
         FROM child_question_notices
         WHERE interaction_id = ? AND body IS NOT NULL`,
      )
      .get(interactionId);
    if (!row) return null;
    return {
      interactionId: row.interaction_id,
      parentThreadId: row.parent_thread_id,
      childThreadId: row.child_thread_id,
      body: row.body,
      createdAt: row.created_at,
    };
  }

  listPendingChildQuestionNoticeIds(): string[] {
    return this.db
      .prepare<[], { interaction_id: string }>(
        "SELECT interaction_id FROM child_question_notices WHERE body IS NOT NULL ORDER BY created_at ASC",
      )
      .all()
      .map((row) => row.interaction_id);
  }

  markChildQuestionNoticeDelivered(interactionId: string): void {
    this.db
      .prepare("UPDATE child_question_notices SET body = NULL WHERE interaction_id = ?")
      .run(interactionId);
  }

  /** Stop retrying pending notices for a parent while preserving interaction_id tombstones. */
  closeChildQuestionNoticesForParent(parentThreadId: string): number {
    return this.db
      .prepare("UPDATE child_question_notices SET body = NULL WHERE parent_thread_id = ? AND body IS NOT NULL")
      .run(parentThreadId).changes;
  }
}

export interface OpenThreadSummary {
  threadId: string;
  projectId: string;
  unansweredCount: number;
  totalOpenCount: number;
  latestAt: number;
  previewQuestions: string[];
}

export interface ChildQuestionNotice {
  interactionId: string;
  parentThreadId: string;
  childThreadId: string;
  body: string;
  createdAt: number;
}
