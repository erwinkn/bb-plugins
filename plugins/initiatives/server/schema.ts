// Storage layout shared with the previous plugin. Keep historical columns and defaults.
export const schema = `
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    objective TEXT NOT NULL,
    member_project_ids TEXT NOT NULL,
    coordinator_thread_id TEXT,
    coordinator_generation INTEGER NOT NULL DEFAULT 0,
    checkpoint TEXT,
    paused INTEGER NOT NULL DEFAULT 0,
    policy TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  , context TEXT NOT NULL DEFAULT '{}', coordinator_stopped_at INTEGER, coordinator_continued_at INTEGER, appearance TEXT);
CREATE TABLE IF NOT EXISTS tasks (
    project_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    brief TEXT,
    status TEXT NOT NULL,
    priority INTEGER NOT NULL,
    depends_on TEXT NOT NULL,
    work_kind TEXT NOT NULL,
    profile_override TEXT,
    profile_source TEXT,
    progress TEXT,
    next_checkpoint TEXT,
    result TEXT,
    accepted_assignment INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, status_set_at INTEGER,
    PRIMARY KEY (project_id, num)
  );
CREATE TABLE IF NOT EXISTS workers (
    project_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    role TEXT NOT NULL,
    label TEXT NOT NULL,
    area TEXT NOT NULL,
    thread_id TEXT,
    generation INTEGER NOT NULL,
    bb_project_id TEXT NOT NULL,
    environment_id TEXT,
    provider_id TEXT,
    model TEXT,
    reasoning_level TEXT,
    state TEXT NOT NULL,
    retention TEXT,
    handoff TEXT,
    forked_from INTEGER,
    native_parent INTEGER NOT NULL DEFAULT 0,
    user_stopped INTEGER NOT NULL DEFAULT 0,
    intervention_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, kind TEXT, retire_request TEXT,
    PRIMARY KEY (project_id, num)
  );
CREATE INDEX IF NOT EXISTS workers_thread ON workers(thread_id);
CREATE TABLE IF NOT EXISTS generations (
    project_id TEXT NOT NULL,
    worker_num INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    provider_thread_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT, hold_reason TEXT,
    PRIMARY KEY (project_id, worker_num, generation)
  );
CREATE INDEX IF NOT EXISTS generations_thread ON generations(thread_id);
CREATE TABLE IF NOT EXISTS assignments (
    project_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    worker_num INTEGER NOT NULL,
    task_nums TEXT NOT NULL,
    route TEXT NOT NULL,
    role TEXT NOT NULL,
    work_kind TEXT,
    thread_id TEXT,
    generation INTEGER NOT NULL,
    profile TEXT NOT NULL,
    actual_profile TEXT,
    fingerprint TEXT,
    bb_project_id TEXT NOT NULL,
    environment_id TEXT,
    state TEXT NOT NULL,
    op_id TEXT NOT NULL UNIQUE,
    op_state TEXT NOT NULL,
    queued_message_id TEXT,
    brief_text TEXT NOT NULL,
    review_of TEXT,
    rationale TEXT,
    report TEXT,
    reported_at INTEGER,
    stop_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, review_key TEXT, brief_delivered INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, pending_identity TEXT, access TEXT NOT NULL DEFAULT 'write' CHECK (access IN ('read-only','write')), checkpoint TEXT, review_targets TEXT, report_notice TEXT, write_scope TEXT, scope_release TEXT, report_seq INTEGER NOT NULL DEFAULT 0, handoff_sources TEXT, label TEXT, reply_to TEXT, blocker_options TEXT, blocked_on_lead INTEGER, placement TEXT,
    PRIMARY KEY (project_id, num)
  );
CREATE INDEX IF NOT EXISTS assignments_thread ON assignments(thread_id);
CREATE INDEX IF NOT EXISTS assignments_queued ON assignments(queued_message_id);
CREATE INDEX IF NOT EXISTS assignments_open_review ON assignments(project_id, json_extract(handoff_sources, '$[0].assignment'),
    json_extract(handoff_sources, '$[0].reportVersion'), num) WHERE role = 'review' AND state IN ('dispatching', 'queued', 'running');
CREATE INDEX IF NOT EXISTS assignments_overview ON assignments(project_id, num, worker_num, task_nums, role, thread_id, generation,
    profile, actual_profile, state, op_state, brief_delivered, review_of, label, pending_identity, reply_to, stop_reason,
    checkpoint, reported_at, report_seq, created_at);
CREATE TABLE IF NOT EXISTS knowledge (
    project_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    topic TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    scope TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    human_attention TEXT NOT NULL,
    blocks TEXT NOT NULL,
    deadline TEXT,
    provenance TEXT NOT NULL,
    supersedes INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, decision_owner TEXT, decision_review TEXT, decision_review_message TEXT, decision_notification TEXT, blocker_choice TEXT, decision_notification_at INTEGER,
    PRIMARY KEY (project_id, num)
  );
CREATE TABLE IF NOT EXISTS updates (
    project_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    summary TEXT NOT NULL,
    body TEXT NOT NULL,
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, num)
  );
CREATE TABLE IF NOT EXISTS project_threads (
    project_id TEXT NOT NULL,
    op_id TEXT PRIMARY KEY,
    thread_id TEXT UNIQUE,
    label TEXT NOT NULL,
    bb_project_id TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    confirmed_at INTEGER
  , discussion INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS project_threads_project ON project_threads(project_id);
CREATE TABLE IF NOT EXISTS project_nested_threads (
    project_id TEXT NOT NULL,
    thread_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    bb_project_id TEXT,
    created_at INTEGER NOT NULL
  , ended TEXT);
CREATE INDEX IF NOT EXISTS project_nested_threads_project ON project_nested_threads(project_id);
CREATE TABLE IF NOT EXISTS report_notices (
    project_id TEXT NOT NULL,
    assignment_num INTEGER NOT NULL,
    cycle TEXT NOT NULL,
    hash TEXT NOT NULL,
    lead_thread_id TEXT NOT NULL,
    queued_id TEXT,
    attempts INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    sent_at INTEGER NOT NULL,
    open INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (project_id, assignment_num)
  );
CREATE TABLE IF NOT EXISTS pr_records (
    project_id TEXT NOT NULL,
    url TEXT NOT NULL,
    stage TEXT,
    note TEXT,
    stage_set_at INTEGER,
    category TEXT,
    waiting_on TEXT,
    changes TEXT,
    decision TEXT,
    worker TEXT,
    assignment TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, url)
  );
CREATE TABLE IF NOT EXISTS pr_notes (
    project_id TEXT NOT NULL,
    url TEXT NOT NULL,
    n INTEGER NOT NULL,
    at INTEGER NOT NULL,
    author TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    link TEXT,
    answered_at INTEGER,
    answered_by TEXT,
    answer TEXT,
    PRIMARY KEY (project_id, url, n)
  );
CREATE TABLE IF NOT EXISTS pr_owners (
    url TEXT PRIMARY KEY,
    project_id TEXT,
    source TEXT NOT NULL,
    set_at INTEGER NOT NULL
  );
CREATE TABLE IF NOT EXISTS pr_states (
    url TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    merged_at INTEGER,
    closed_at INTEGER,
    checked_at INTEGER NOT NULL,
    error TEXT
  );
CREATE TABLE IF NOT EXISTS pr_watches (
    url TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    node_id TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    since INTEGER NOT NULL,
    state TEXT,
    gen INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  , watcher_thread_id TEXT);
CREATE TABLE IF NOT EXISTS pr_wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    url TEXT NOT NULL,
    worker TEXT,
    head TEXT NOT NULL,
    pr TEXT NOT NULL,
    changes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    state TEXT NOT NULL,
    sent_at INTEGER,
    routed TEXT,
    refusals INTEGER NOT NULL DEFAULT 0
  , thread_id TEXT);
CREATE INDEX IF NOT EXISTS pr_wakes_state ON pr_wakes(state, id);
CREATE INDEX IF NOT EXISTS pr_wakes_url ON pr_wakes(url, id);
CREATE TABLE IF NOT EXISTS question_tool_roles (
    thread_id TEXT PRIMARY KEY, published INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS worker_question_notices (
    interaction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sender TEXT NOT NULL, body TEXT
);
CREATE INDEX IF NOT EXISTS projects_by_coordinator ON projects(coordinator_thread_id);
`;
