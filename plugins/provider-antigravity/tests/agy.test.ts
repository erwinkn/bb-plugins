import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountFromTokenText,
  agyEnv,
  agyErrorMessage,
  createSymlinkedTempHome,
  ensureProfileShim,
  loginResponse,
  nonInteractiveCliEnvEntries,
  parseAuthorizationUrl,
  prependPathDir,
  resolveAgy,
  summarizeAgyError,
  usageWindowsFromAnswer,
} from "../src/agy.js";
import { usageSnapshotSchema } from "../src/contract.js";

const VERIFY_URL =
  "https://accounts.google.com/v3/signin/continue?plt=AKgnsbt&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&flowName=GeneralOAuthLite";

const ELIGIBILITY_OUTPUT = [
  "Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
  "",
  "Alternatively, try signing in with another personal Google account.",
  "",
  "Please verify your account in your browser to continue:",
  VERIFY_URL,
  "",
].join("\n");

const execFileAsync = promisify(execFile);

const dirs: string[] = [];
async function tmpDir(prefix = "agy-unit-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("account and parsing", () => {
  it("reads account email and credential hash from token JSON", () => {
    const valid = accountFromTokenText(
      JSON.stringify({
        token: { refresh_token: "rt-123" },
        id_token_email: "erwin@example.com",
      }),
    );
    expect(valid.signedIn).toBe(true);
    expect(valid.email).toBe("erwin@example.com");
    expect(valid.credential).toHaveLength(16);
    expect(accountFromTokenText("{bad")).toEqual({ signedIn: false, email: null, credential: null });
    expect(accountFromTokenText(JSON.stringify({ token: {} }))).toEqual({
      signedIn: false,
      email: null,
      credential: null,
    });
  });

  it("extracts Google OAuth URL and validates pasted code or callback URL", () => {
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc123";
    expect(parseAuthorizationUrl(`Open:\n${url}\nPaste code:`)).toEqual({ url, state: "abc123" });
    expect(parseAuthorizationUrl("https://example.com/?state=abc")).toBeNull();

    expect(loginResponse("abc123", "4/0A-code_123")).toBe("4/0A-code_123");
    expect(loginResponse("abc123", "https://antigravity.google/oauth-callback?state=abc123&code=xyz")).toBe(
      "https://antigravity.google/oauth-callback?state=abc123&code=xyz",
    );
    expect(loginResponse("abc123", "https://antigravity.google/oauth-callback?state=wrong&code=xyz")).toBeNull();
    expect(loginResponse("abc123", "code\nsecond-line")).toBeNull();
  });

  it("parses agy usage --json windows with 5h before 7d and omits disabled buckets", () => {
    const windows = usageWindowsFromAnswer({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.15,
                  reset_time: "2026-12-08T08:57:50Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.83,
                  reset_time: "2026-12-05T01:16:19Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0,
                  reset_time: "2026-12-08T13:31:39Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  disabled: true,
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    expect(windows).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini 5h",
        kind: "five-hour",
        group: "gemini",
        usedPercent: expect.closeTo(17, 5),
        resetsAt: "2026-12-05T01:16:19.000Z",
      },
      {
        id: "gemini-weekly",
        label: "Gemini 7d",
        kind: "weekly",
        group: "gemini",
        usedPercent: expect.closeTo(85, 5),
        resetsAt: "2026-12-08T08:57:50.000Z",
      },
      {
        id: "3p-weekly",
        label: "Claude/GPT 7d",
        kind: "weekly",
        group: "third-party",
        usedPercent: 100,
        resetsAt: "2026-12-08T13:31:39.000Z",
      },
    ]);
  });
});

describe("isolation helpers", () => {
  it("createSymlinkedTempHome links profile dir and cleans up without touching the profile", async () => {
    const profileDir = await tmpDir("agy-prof-");
    await writeFile(path.join(profileDir, "sentinel.txt"), "keep-me", "utf8");

    const { tmpHome, cleanup } = await createSymlinkedTempHome(profileDir, "agy-test-home-");
    const linked = await readFile(path.join(tmpHome, ".gemini", "antigravity-cli", "sentinel.txt"), "utf8");
    expect(linked).toBe("keep-me");

    await cleanup();
    await expect(access(tmpHome)).rejects.toThrow();
    expect(await readFile(path.join(profileDir, "sentinel.txt"), "utf8")).toBe("keep-me");
  });

  it("ensureProfileShim writes executable shim and resolveAgy skips excluded shim dir", async () => {
    const root = await tmpDir("agy-shim-");
    const shimDir = path.join(root, "bin");
    const realDir = path.join(root, "real");
    await mkdir(realDir, { recursive: true });
    const shimPath = await ensureProfileShim(shimDir);
    const shimStat = await stat(shimPath);
    expect(shimStat.mode & 0o111).toBeGreaterThan(0);

    const fakeReal = path.join(realDir, "agy");
    await writeFile(fakeReal, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    const combinedPath = prependPathDir(shimDir, realDir);
    expect(await resolveAgy(combinedPath, shimDir)).toBe(fakeReal);
    expect(await resolveAgy(shimDir, shimDir)).toBeNull();
  });

  it("executes profile shim for acp, non-acp, spaces in paths, stale REAL_BIN, and self-exec guard", async () => {
    const root = await tmpDir("agy-shim-exec-");
    const shimDir = path.join(root, "shim bin");
    const realDir = path.join(root, "real bin");
    const geminiDir = path.join(root, "profiles root");
    await mkdir(realDir, { recursive: true });
    const shimPath = await ensureProfileShim(shimDir);

    const fakeReal = path.join(realDir, "agy");
    await writeFile(
      fakeReal,
      `#!/bin/sh
printf 'ARGS=%s\\n' "$*"
printf 'PATH=%s\\n' "$PATH"
printf 'LEAK=%s|%s|%s|%s\\n' "\${BB_ANTIGRAVITY_REAL_BIN:-}" "\${BB_ANTIGRAVITY_GEMINI_DIR:-}" "\${BB_ANTIGRAVITY_APP_DATA_NAME:-}" "\${BB_ANTIGRAVITY_SHIM_DIR:-}"
`,
      { mode: 0o755 },
    );

    // 1. acp subcommand injects --gemini-dir and --app-data-dir, strips shim dir (even with trailing slash), unsets BB_ANTIGRAVITY_*
    const acpRes = await execFileAsync(shimPath, ["acp", "--dangerously-skip-permissions"], {
      env: {
        PATH: `${shimDir}/:${realDir}:/usr/bin:/bin`,
        BB_ANTIGRAVITY_REAL_BIN: fakeReal,
        BB_ANTIGRAVITY_SHIM_DIR: shimDir,
        BB_ANTIGRAVITY_GEMINI_DIR: geminiDir,
        BB_ANTIGRAVITY_APP_DATA_NAME: "acct_123",
      },
    });
    expect(acpRes.stdout).toContain(`ARGS=acp --gemini-dir ${geminiDir} --app-data-dir acct_123 --dangerously-skip-permissions`);
    expect(acpRes.stdout).not.toContain(`PATH=${shimDir}`);
    expect(acpRes.stdout).toContain("LEAK=|||");

    // 2. Non-acp subcommand passes through without injecting flags
    const verRes = await execFileAsync(shimPath, ["--version"], {
      env: {
        PATH: `${shimDir}:${realDir}:/usr/bin:/bin`,
        BB_ANTIGRAVITY_REAL_BIN: fakeReal,
        BB_ANTIGRAVITY_SHIM_DIR: shimDir,
        BB_ANTIGRAVITY_GEMINI_DIR: geminiDir,
        BB_ANTIGRAVITY_APP_DATA_NAME: "acct_123",
      },
    });
    expect(verRes.stdout).toContain("ARGS=--version");
    expect(verRes.stdout).not.toContain("--gemini-dir");

    // 3. Stale/missing BB_ANTIGRAVITY_REAL_BIN falls back to command -v agy on stripped PATH
    const fallbackRes = await execFileAsync(shimPath, ["--version"], {
      env: {
        PATH: `${shimDir}:${realDir}:/usr/bin:/bin`,
        BB_ANTIGRAVITY_REAL_BIN: path.join(root, "does-not-exist"),
        BB_ANTIGRAVITY_SHIM_DIR: shimDir,
      },
    });
    expect(fallbackRes.stdout).toContain("ARGS=--version");

    // 4. Self-exec guard exits 127 instead of looping when no real agy exists
    await expect(
      execFileAsync(shimPath, ["--version"], {
        env: {
          PATH: `${shimDir}:/usr/bin:/bin`,
          BB_ANTIGRAVITY_REAL_BIN: shimPath,
        },
      }),
    ).rejects.toMatchObject({ code: 127 });
  });
});

describe("agy error summaries", () => {
  it("keeps the eligibility message and the verification link, never <link>", () => {
    const summary = summarizeAgyError(ELIGIBILITY_OUTPUT);
    expect(summary).toEqual({
      message:
        "Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
      verificationUrl: VERIFY_URL,
    });
    expect(JSON.stringify(summary)).not.toContain("<link>");
  });

  it("reads stderr before stdout, prefers Google URLs, and strips inline URLs and ANSI codes", () => {
    const summary = summarizeAgyError(
      "\u001b[31mError: see https://example.com/help (or below)\u001b[0m",
      `Docs: https://example.com/docs\n${VERIFY_URL}.`,
    );
    expect(summary.message).toBe("see (or below)");
    expect(summary.verificationUrl).toBe(VERIFY_URL);
  });

  it("falls back to the last text line, then the boilerplate, then a generic note", () => {
    expect(agyErrorMessage("warming up\nquota service unavailable\nhttps://status.example.com")).toBe(
      "quota service unavailable",
    );
    expect(
      summarizeAgyError(`Please verify your account in your browser to continue:\n${VERIFY_URL}`).message,
    ).toBe("Please verify your account in your browser to continue:");
    expect(summarizeAgyError(VERIFY_URL)).toEqual({
      message: "Verification link provided.",
      verificationUrl: VERIFY_URL,
    });
    expect(summarizeAgyError("", "  \n")).toEqual({ message: null, verificationUrl: null });
  });

  it("ignores non-http links and clamps long messages", () => {
    expect(summarizeAgyError("Error: bad\njavascript:alert(1)\nftp://x.example.com/f").verificationUrl).toBeNull();
    const long = agyErrorMessage(`Error: ${"x".repeat(400)}`);
    expect(long).toHaveLength(300);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("parses error snapshots with and without verificationUrl", () => {
    expect(usageSnapshotSchema.parse({ status: "error", message: "old cache" })).toEqual({
      status: "error",
      message: "old cache",
    });
    expect(
      usageSnapshotSchema.parse({ status: "error", message: "verify", verificationUrl: VERIFY_URL }),
    ).toMatchObject({ verificationUrl: VERIFY_URL });
  });
});

describe("non-interactive CLI environment defaults", () => {
  it("injects all 4 non-interactive defaults in agyEnv and nonInteractiveCliEnvEntries without setting CI", () => {
    const env = agyEnv({ PATH: "/usr/bin", PAGER: undefined });
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.PAGER).toBe("cat");
    expect(env.GIT_PAGER).toBe("cat");
    expect(env.CI).toBeUndefined();

    const entries = nonInteractiveCliEnvEntries({ PATH: "/usr/bin", GIT_PAGER: undefined });
    expect(entries.map((e) => [e.name, e.value])).toEqual([
      ["GH_PROMPT_DISABLED", "1"],
      ["GIT_TERMINAL_PROMPT", "0"],
      ["PAGER", "cat"],
      ["GIT_PAGER", "cat"],
    ]);
    expect(entries.every((e) => e.reason.length > 0)).toBe(true);
    expect(entries.some((e) => e.name === "CI")).toBe(false);
  });

  it("preserves pre-existing values for any of the 4 env vars without clobbering them", () => {
    const customEnv: NodeJS.ProcessEnv = {
      GH_PROMPT_DISABLED: "0",
      GIT_TERMINAL_PROMPT: "1",
      PAGER: "less -R",
      GIT_PAGER: "",
    };
    const env = agyEnv(customEnv);
    expect(env.GH_PROMPT_DISABLED).toBe("0");
    expect(env.GIT_TERMINAL_PROMPT).toBe("1");
    expect(env.PAGER).toBe("less -R");
    expect(env.GIT_PAGER).toBe("");
    expect(nonInteractiveCliEnvEntries(customEnv)).toEqual([]);

    const partial = nonInteractiveCliEnvEntries({ PAGER: "more", GIT_TERMINAL_PROMPT: "1" });
    expect(partial.map((e) => [e.name, e.value])).toEqual([
      ["GH_PROMPT_DISABLED", "1"],
      ["GIT_PAGER", "cat"],
    ]);
  });
});
