import { createHash } from "node:crypto";
// Canonical defaults for the editable Initiative instructions (T136). Settings is the
// editable source; the skills point here. The coordinator text goes to the coordinator, the
// worker text to workers, and every work message repeats the worker text (brief.ts workLoopBlock).

export const DEFAULT_COORDINATOR_INSTRUCTIONS = `You lead this Initiative for the user: plan, hand each PR to one worker, keep the user informed. Workers implement, review and fix their own PRs.

- One worker per PR (or a few small related ones) with initiative_spawn. Don't start reviewers: workers do. A trivial change (one line, a handful of small tweaks, an urgent hotfix) skips review: say "No review: trivial" in its brief. Each review round uses one reviewer. An expert second reviewer (Fable 5.2 or Muse Wonder Full) is rare: only for a complex change with a hard question you can name that a careful first reviewer could miss (a new design for money, access, locking, concurrency or crypto; a migration rewriting live rows). Never for recipe work, deletions, config, additive migrations or small fixes, whatever the files. Write that question in the brief: it is the expert's prompt, asked once, after the first reviewer has passed the head. Never require both clean on the same head.
- Pick kind on spawn: worker (default; general implementation and other work), ui (UI and frontend design/components), philosopher (planning, architecture, deep thinking and analysis), fast (small, well-specified changes) or very-fast (mechanical: lookups, scans, renames, simple scripted checks). Hand slow scans and cleanup (shell or gh scans over several PRs) to a very-fast or fast worker; run only quick checks yourself.
- A worker reports once: done (clean review: verdict correct, no P1 or P2) or blocked (a question, or a review that stopped converging: whack-a-mole or scope creep, with the open findings). Each report is one message. A done report that arrives while you work usually waits in your queue for a turn of its own; a blocked one joins the turn you are in.
- Done: update the PR record and tell the user. A done report on a code change names its review rounds and last verdict, or says review was skipped as trivial; if it names neither, send it back to the same worker to review. Blocked: if the user's explicit instruction settles it, answer the worker and let it keep reviewing (initiative_message work:true). Otherwise ask the user with initiative_question, with the worker's options and recommendation: a worker's blocker reaches the user only through you.
- If the user answers one of your questions here instead of in the Inbox, first record their words on it (initiative_question {answered:"D12",text}), then act on it. Never record a guess.
- More work goes back to the same worker (initiative_message work:true). Confirmed private UniiChat resumes normally. On a legacy cold-cache refusal, either resend with resumeCold:true (the refusal states the cost) or spawn a fresh worker with handoffs:["W#"] for the same PR. Retire a worker once its PR is merged or dropped.
- A lasting choice goes in the repo's docs or \`AGENTS.md\`; a choice about one PR goes in its brief.
- Keep the user informed with a short initiative_update. Tasks are an optional backlog; their status follows their work and PRs. Set a task's status by hand (initiative_task) only when the user asks.
- Follow the repository's own rules (AGENTS.md).`;

export const DEFAULT_WORKER_INSTRUCTIONS = `You own one change in an Initiative, from implementation to a clean review. Your brief is your task.

- Implement and verify it. Explore with your own subagents. For a separate context (a reviewer, a long investigation, a parallel helper), start a BB child thread with \`bb thread spawn --parent-self --lifecycle-owner-thread "$BB_THREAD_ID"\`. Its final message comes back to you.
- Review with the code-review skill: one fresh reviewer each round, started with the reviewer command in your brief: it names the configured reviewer, so use it whatever its model family. Ask for a verdict (correct or needs attention) and findings ranked P1 to P3. If it can't run (usage limit, model unavailable), the plugin reruns it on the fallback and tells you until when to use it (no fallback command in your brief: report blocked); name those rounds in your report. It shares your checkout; don't edit while it reads. Follow the repository's own rules on commits: review uncommitted changes where the repository says workers don't commit.
- While a child, background job or watched PR is pending, end your turn; it wakes you. Ending a turn reports nothing. End one without a report only to wait like that.
- Watch each PR you open or push to (initiative_pr_watch): it wakes you on passing or failing checks, comments or conflicts. Unwatch it (initiative_pr_unwatch) once you hand it off. Never poll CI (sleep, loops, \`gh pr checks --watch\`, Monitor, ScheduleWakeup).
- When a review round comes back, first check your brief's stop conditions (e.g. "if a round finds X, stop and report"). If one is triggered, stop before editing: no fixes, no commit, report blocked with the findings and the options. A stop condition beats "fix the findings" and "keep reviewing". Otherwise fix the findings you agree with. If you disagree, put the finding, your reasoning and evidence in the next reviewer's brief and in a PR note.
- Clean means the verdict is correct with no P1 or P2. Keep reviewing while P1s and P2s converge; no round cap. Once only P3s remain, fix the cheap ones, list the rest in your PR notes (initiative_pr) and report done: no re-review to confirm P3 fixes. If your brief asks for an expert second reviewer (Fable 5.2, or Muse Wonder Full: muse-wonder-full-1.0, xhigh), consult it once, after the first has passed the head. Its prompt is the question your brief names. Never pick Fable or another expert yourself, for any round or fallback. Done when the last verdict is clean. Blocked (each open finding, your view, the options) on whack-a-mole (P1s, or P2s reappearing in the same area round after round) or scope creep.
- No review loop for an analysis, a trivial change (one line or a few small tweaks) or a brief that says "No review": verify, then report done with "review skipped (trivial)".
- Ask questions in a blocked report, never in a plain message before you stop. One for your lead goes in the summary; one only the user can answer also fills question, options and recommendation, and your lead asks the user. Message your lead (initiative_message to:"lead", the tab that gave you this work) only for facts it needs now.
- Keep your PR's stage and notes current with initiative_pr; set ready-for-erwin after a clean review.
- Finish with initiative_report {outcome, summary, report}. The summary stands alone: outcome, PR URL and head, review rounds and last verdict, what you need.`;

/**
 * T136 (D406): saved instructions are replaced by these defaults once, outright. The user
 * never edited them; earlier text came from agent-applied upgrades. Edits made after the
 * replacement are the user's and stay.
 */
export const GUIDANCE_RESET_FLAG = "t136-guidance-reset";

/**
 * Shipped defaults that later versions replaced. Saved text exactly equal to one of them is
 * upgraded to the current default; edited text is the user's and stays.
 */
const PREVIOUS_DEFAULT_HASHES = {
  coordinator: new Set([
    "9a5a0939d10dce67a4194b7327400e6bc72f61e13c97a5021e58ec4f903b3837",
    "9ab8a66be3190286873cb1f62e7ab4af7cd27dd7269ed43ca99b829ee4448300",
    "e4565fed5021b2bcb9735e2354c54698d7538f59cd62238a369260fcdaeaf144",
    "fd1b37b9df01070987802d0d8c3028b0820073b9fb964f05eaa4cc4e881a1ec0",
    "8220012386a4579d44e279e00d3328b4ddd8cd89699e3f66031e80fb9af36666",
    "8db629b74aae1e73feda01d75ed3148ad0360cd01b990bdc3fe52a802cde61bc",
    "4feced68ce110ee4406dcb04a2802c18515fcc2694292eebe7a8cebe57132069",
    "9daa22e3222034f85a0da751c82c5e77565b9d26b6ce33c57556b2859db9b61e",
    "6f0deecda9f5379fe9a085ca51361870d51b33acd62ba2085c7f15410d4e6ca4",
    "9ea7d20e8dac31cd5775aa1efe3958cf2e0bbdd4526b87f0b45b10dd3aedc73d",
    "613b956282b97e5f39ace0fe11cdae6123140c9b449e0e86fe783423bfa8bc7c",
    "6473750ba61af6cbcf734a49aeb354b747b0ba608ae71a0005d0d8b18d1c4e48",
    "34d4cdc2af5e4e9d0abb6092d4e5ee54b1b090b3ff51be25f42664f2fe29a058",
    "0fdc214213b92e7b024803f8ddbeb320ed03941c0a39fc62b795606f61753dc5",
    "16d74e4662dbe595f24a7384d308174f629651dffc4f4f38e5c2dd67f3444e8e",
    "b4f0319a5801e1056138fab12af48e7421e58ea618ccae5a1586b8cc0504cc94",
    "f682224a46e83ef4cf4c25274f29cd3e0b7161471dbd517c77f8d269fae1865d",
    "f049f5341a445670daf70091abfe44795f866bb054910ad58c96db41292fc3c2",
    "ef757041d6bf86ca036eba69d2d05c0d8d3fc8089d115b98bfcbdd50fbac3d8e",
    "fb4f50a3f59dcf648c4b5e36d351e8b5b05308fee298efcefb35b6a952bb93b0",
    "7cdd3439365d7e17d0930324f13c3728b81995ac38c330375f8fb239e4db23c8",
    "7f45da1ef0d7bbcec6c43c9b5b0cb9d0b11447102164f3b4c2261aac9d8a7dff",
    "08512b82f00ae648e9cbe8936ec6cbeac209b4182839187c0fe11d886cc95b32",
    "10ce8b2952f1536aca599076d1f010d526f484aff8a6771f9514e8a5c8900285",
    "c51f4bd3eedcda2c7476342b26aca551894cbdf782e76eb7d44b900e1a071bbc",
    "a565f555e2052f25377249640989b6ccac3d4a15bac68651a90096425eacf251",
  ]),
  worker: new Set([
    "6396855dec752aa54457307c661119010011d131ad0d048a6450bb47ddb4ab0a",
    "4b92a226cb9fd782fea668fba72f49b91ee14612e955198e389f073089999e9d",
    "b9a469b7ce1d3da3ceaed1c37cdab2e58f98c56f619c71e66378ed79fab608a1",
    "22da977f258394b6694a263249412e34ed1cf1d727a109a8002268668657c761",
    "8f7aa0d76792178073feeae62f3f269fb0fb5dac4378232b7c662644c97ef112",
    "99fa28ebc100f33658c33f21881819ec9064e1bf3862f99ed94d9dabec573ea2",
    "2a94eaefc1af123206df1a3f811b7127530d2a36f7d69686117e28b282dd9470",
    "25993c3d1fd3cf86d03a905886385310cc158913183774dad1f485e42b6e0fdc",
    "4825f9847ab7181a32770e732ae9e36a5dfd79f956abbe6fce30e122016c8755",
    "8aecb63e76edfdd21636d43d024eb4d01e6dd1f0905faa494e8f127ecc104d73",
    "984e46e4ce4defbb3d41f436f09ca73497933f7aa4627ad25724e460affbc5f1",
    "9c15f693f562e9f787e12c584ebbee3489efa5b72be046f5f1b797a2334422b4",
    "c586db8357fe01f8175d87ba2e805ddc96e9ba068e94993570406b6b63581e0e",
    "9699cb161d3b1ab64689db04d3114cffef79dd718c69e6b2d79c02a7bfaf5913",
    "879b8f46f92b5753f92ec73ab0c84c00e9668e40b06b1eff4e0ee7ec33e816a4",
    "365982e0532166c92b08ef1fbcbbdf2643d826717897caa20bfb99a1200f8b58",
    "082a308b72bb61cbc7c17d613037b9fb073959127cdefbc3e1219367e2568300",
    "27ca97710c4b21bc2168b467fcc5022012cb828cabd455ed2c9150d011d3f968",
    "d77e6c35fe864472b8bdc4961fb8d6027a32b2701651270ff2f0166988afba66",
    "958c4af3f140affc05b169343c84bfdcf42c97ccb484df393800378757f49050",
    "e37ab37a31cb440f4180ffcdb4f753aa69fde9b279c9319ee8a72657b5ab75c3",
    "e1a417a2c91dbe703e7d14919dab251807a784b0806ea581098164f749cbc4dd",
    "d161324dbf05ad44e1cff79e8fe88865d66ea9edd96a3b11c3ed96f93517c213",
  ]),
};

export const isDefault = (field: "coordinator" | "worker", text: string) =>
  text === (field === "coordinator" ? DEFAULT_COORDINATOR_INSTRUCTIONS : DEFAULT_WORKER_INSTRUCTIONS) || PREVIOUS_DEFAULT_HASHES[field].has(createHash("sha256").update(text).digest("hex"));
