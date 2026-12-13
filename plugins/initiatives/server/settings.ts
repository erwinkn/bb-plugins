import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_PROFILES,
  PROFILE_KEYS,
  profileSchema,
  parsePolicy,
  parseProfiles,
  type Profile,
  type ProfileKey,
} from "../shared/types";

const coordinator =
  "Give each worker a clear brief and completion condition. Pick the worker kind by task: worker (Gemini 4 Neon via FX with Antigravity fallback) is the default workhorse; senior (GPT-6.3 Astra High) handles hard backend work, complex debugging, architecture or deep reviews; ui (GPT-6.3 Astra High) handles UI work, from concrete visual references, checking its rendered frames; fast and very-fast (Claude Sonnet and Haiku) handle straightforward, well-specified tasks or mechanical checks where Claude cannot introduce slop. Use Claude Opus 5.5 only when the user explicitly asks for it. Review pairing: review Neon workers only with Gemini 4 Neon (never another model family), review Claude workers with Gemini 4 Neon, and have Codex workers self-review (Gemini 4 Neon second opinion only if needed). Read each report before assigning follow-up work. Put questions that need the user in the Initiative Inbox.";
const worker =
  "You report to your coordinator. Never ask the user questions in this thread, including async questions, AskUserQuestion, request_user_input and questions_ask. Ask your lead with initiative_message. If a human decision blocks work, use initiative_report with outcome blocked. Verify the outcome in your brief and follow the review guidance below. Report the result and supporting evidence with initiative_report, called on its own (after initiative_pr, never batched with it) with a concise summary and report. End your turn while a reviewer or watched PR is pending.";
const profileMap = z.partialRecord(z.enum(PROFILE_KEYS), profileSchema);

export function settings(bb: BbPluginApi) {
  const multiline = { type: "string", experimental_multiline: true } as const;
  const handle = bb.settings.define({
    coordinatorInstructions: { ...multiline, label: "Coordinator instructions", default: coordinator },
    workerInstructions: { ...multiline, label: "Worker instructions", default: worker },
    executionProfiles: {
      ...multiline,
      label: "Execution profiles",
      default: "{}",
      experimental_schema: z.string().refine((text) => {
        try {
          return profileMap.safeParse(parseProfiles(z.record(z.string(), z.unknown()).parse(JSON.parse(text))))
            .success;
        } catch {
          return false;
        }
      }),
    },
  });
  let current = { coordinatorInstructions: coordinator, workerInstructions: worker, executionProfiles: "{}" };
  let edited = false;
  handle.onChange((next) => {
    edited = true;
    current = { ...next, executionProfiles: JSON.stringify(parseProfiles(JSON.parse(next.executionProfiles))) };
  });
  const ready = handle.get().then((saved) => {
    if (!edited)
      current = { ...saved, executionProfiles: JSON.stringify(parseProfiles(JSON.parse(saved.executionProfiles))) };
  });
  function profiles(policy: string): Record<ProfileKey, Profile> {
    return {
      ...DEFAULT_PROFILES,
      ...parsePolicy(JSON.stringify({ profiles: JSON.parse(current.executionProfiles) })),
      ...parsePolicy(policy),
    };
  }
  return { ready, handle, current: () => current, profiles };
}

export function reviewerCommand(profile: Profile) {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const args = ["--provider", profile.providerId, "--model", profile.model, "--reasoning-level", profile.reasoningLevel];
  if (profile.serviceTier) args.push("--service-tier", profile.serviceTier);
  return (
    'bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID" ' +
    args.map(quote).join(" ") +
    ' --title "Review r<N>" --prompt-file "$BB_THREAD_STORAGE/review-r<N>.md"'
  );
}
