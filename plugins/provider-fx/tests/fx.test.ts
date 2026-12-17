import { mkdir, readFile, stat, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callbackLine,
  defaultRunStatus,
  displayPath,
  ensureGoogleSettings,
  fxEnv,
  fxErrorMessage,
  linkSharedEntries,
  nonInteractiveCliEnvEntries,
  parseAuthorizationUrl,
  parseFxStatus,
  probeFxStatus,
  resolveFx,
  startFxGoogleLogin,
  statCredential,
} from "../src/fx.js";
import { copyFxSession, sessionDir } from "../src/session-carryover.js";
import {
  AUTH_URL,
  CALLBACK,
  LOGIN_BANNER,
  cleanupDirs,
  fakeChild,
  flush,
  signIn,
  statusJson,
  tmpDir,
  writeExecutable,
} from "./helpers.js";

afterEach(cleanupDirs);

describe("fx status --json", () => {
  it("reads a Google profile's auth state, as fx 0.0.20 prints it", () => {
    expect(parseFxStatus(statusJson({ auth: "ok" }))).toEqual({ auth: "ok", message: null });
    expect(
      parseFxStatus(
        statusJson({ auth: "missing", auth_help: "Google AI Ultra plan is not signed in; no other credential was selected." }),
      ),
    ).toEqual({ auth: "missing", message: "Google AI Ultra plan is not signed in; no other credential was selected." });
    expect(parseFxStatus(statusJson({ auth: "ok", auth_expired: true, auth_help: "Run fx login google" }))).toEqual({
      auth: "expired",
      message: "Run fx login google",
    });
    expect(
      parseFxStatus(
        statusJson({ auth: "Google AI Ultra plan", auth_expired: true, auth_refreshable: false, auth_help: "Expired" }),
      ),
    ).toEqual({
      auth: "expired",
      message: "Expired",
    });
    expect(
      parseFxStatus(
        statusJson({
          auth: "Google AI Ultra plan",
          connected_providers: ["google"],
          auth_expired: true,
          auth_refreshable: true,
        }),
      ),
    ).toEqual({ auth: "ok", message: null });
    expect(
      parseFxStatus(statusJson({ auth: "expired", auth_refreshable: true, auth_help: "Sign in again" })),
    ).toEqual({ auth: "expired", message: "Sign in again" });
  });

  it("never reads a Vercel Gateway profile as signed in or out of Google", () => {
    // Exact shape of a fresh FX_HOME: no settings.json, so fx checks AI Gateway.
    const gateway = {
      code: 0,
      stderr: "fx: note: Other users could write to $FX_HOME, so fx took that access away.\n",
      stdout: `${JSON.stringify({ kind: "status", model: "google/gemini-4-neon", auth: "missing", auth_help: "fx needs access to Vercel AI Gateway." })}\n`,
    };
    expect(parseFxStatus(gateway)).toMatchObject({ auth: "error", message: expect.stringContaining("not Google") });
  });

  it("reports an unreadable answer by fx's own error line", () => {
    expect(parseFxStatus({ code: 1, stdout: "", stderr: "fx status: Saved credential storage is unavailable.\n" })).toEqual({
      auth: "error",
      message: "Saved credential storage is unavailable.",
    });
    expect(parseFxStatus({ code: 2, stdout: "garbage", stderr: "" })).toMatchObject({ auth: "error" });
    expect(fxErrorMessage("fx login: failed to sign in\n")).toBe("Failed to sign in");
    expect(fxErrorMessage("see https://example.com/x for details\n")).toBe("See for details");
  });

  it("runs `fx status --json` with FX_HOME and FX_DISABLE_KEYCHAIN=1 in the profile", async () => {
    const bin = await tmpDir("fx-bin-");
    const fxHome = await tmpDir("fx-home-");
    const fx = await writeExecutable(
      path.join(bin, "fx"),
      `#!/bin/sh\nprintf '{"kind":"status","model_source":"Google","auth":"%s","args":"%s","home":"%s","cwd":"%s"}\\n' "$FX_DISABLE_KEYCHAIN" "$*" "$FX_HOME" "$(pwd)"\n`,
    );
    const result = await defaultRunStatus(fx, fxHome, new AbortController().signal);
    const json = JSON.parse(result.stdout);
    expect(json).toMatchObject({ auth: "1", args: "status --json", home: fxHome });
    expect(await probeFxStatus(fxHome, { command: fx })).toEqual({ auth: "ok", message: null });
  });

  it("gives up on a hung fx status when aborted", async () => {
    const bin = await tmpDir("fx-bin-");
    const fx = await writeExecutable(path.join(bin, "fx"), "#!/bin/sh\nsleep 30\n");
    const controller = new AbortController();
    const run = probeFxStatus(bin, { command: fx, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect(await run).toMatchObject({ auth: "error" });
  });
});

describe("profile files", () => {
  it("finds fx on PATH, then in ~/.local/bin, and skips non-executables", async () => {
    const home = await tmpDir("fx-home-");
    const onPath = await tmpDir("fx-path-");
    await writeFile(path.join(onPath, "fx"), "not executable");
    expect(await resolveFx(onPath, home)).toBeNull();
    const local = await writeExecutable(path.join(home, ".local", "bin", "fx"), "#!/bin/sh\n");
    expect(await resolveFx(onPath, home)).toBe(local);
    const preferred = await writeExecutable(path.join(onPath, "bin2", "fx"), "#!/bin/sh\n");
    expect(await resolveFx(`${path.join(onPath, "bin2")}${path.delimiter}${onPath}`, home)).toBe(preferred);
  });

  it("points a profile at Google without losing other settings", async () => {
    const fxHome = await tmpDir("fx-home-");
    expect(await ensureGoogleSettings(fxHome, "force")).toBe("written");
    const file = path.join(fxHome, "settings.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      provider: "google",
      credential_source: "google_subscription",
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await ensureGoogleSettings(fxHome, "force")).toBe("unchanged");

    await writeFile(file, JSON.stringify({ provider: "gateway", theme: "dark" }));
    expect(await ensureGoogleSettings(fxHome, "fill")).toBe("unchanged");
    expect(await ensureGoogleSettings(fxHome, "force")).toBe("written");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      provider: "google",
      credential_source: "google_subscription",
      theme: "dark",
    });

    await writeFile(file, "[1,2]");
    expect(await ensureGoogleSettings(fxHome, "force")).toBe("skipped");
    await writeFile(file, "{not json");
    expect(await ensureGoogleSettings(fxHome, "fill")).toBe("skipped");
    expect(await readFile(file, "utf8")).toBe("{not json");
  });

  it("detects the credential file and extracts refresh_token_expires_at_s", async () => {
    const fxHome = await tmpDir("fx-home-");
    expect(await statCredential(fxHome)).toEqual({ present: false, mtimeMs: null, refreshExpiresAtMs: null });
    await signIn(fxHome, 1_700_000_000_000);
    expect(await statCredential(fxHome)).toEqual({
      present: true,
      mtimeMs: 1_700_000_000_000,
      refreshExpiresAtMs: null,
    });
    await writeFile(
      path.join(fxHome, "google-auth.json"),
      JSON.stringify({
        schema_version: 1,
        active_account_sub: "sub-2",
        accounts: {
          "sub-1": { refresh_token: "secret-1", refresh_token_expires_at_s: 1_700_000_100 },
          "sub-2": { refresh_token: "secret-2", refresh_token_expires_at_s: 1_800_000_200 },
        },
      }),
    );
    const active = await statCredential(fxHome);
    expect(active).toMatchObject({ present: true, refreshExpiresAtMs: 1_800_000_200_000 });
    expect(JSON.stringify(active)).not.toContain("secret");

    await writeFile(
      path.join(fxHome, "google-auth.json"),
      JSON.stringify({
        schema_version: 1,
        accounts: { "only-sub": { refresh_token_expires_at_s: 1_800_000_500 } },
      }),
    );
    expect((await statCredential(fxHome)).refreshExpiresAtMs).toBe(1_800_000_500_000);

    await writeFile(path.join(fxHome, "google-auth.json"), "");
    expect((await statCredential(fxHome)).present).toBe(false);
  });

  it("links shared skills and MCP config from ~/.fx into a new profile, never overwriting", async () => {
    const source = await tmpDir("fx-src-");
    const profile = await tmpDir("fx-profile-");
    await mkdir(path.join(source, "skills"));
    await writeFile(path.join(source, "mcp.json"), "{}");
    await writeFile(path.join(profile, "AGENTS.md"), "mine");
    await writeFile(path.join(source, "AGENTS.md"), "theirs");
    await linkSharedEntries(source, profile);
    expect(await readlink(path.join(profile, "skills"))).toBe(path.join(source, "skills"));
    expect(await readlink(path.join(profile, "mcp.json"))).toBe(path.join(source, "mcp.json"));
    expect(await readFile(path.join(profile, "AGENTS.md"), "utf8")).toBe("mine");
  });

  it("shortens paths under home", () => {
    expect(displayPath("/home/u/.fx", "/home/u")).toBe("~/.fx");
    expect(displayPath("/srv/x", "/home/u")).toBe("/srv/x");
  });

  it("injects non-interactive CLI env defaults without clobbering pre-existing values or setting CI", () => {
    const env = fxEnv("/profiles/a", { PATH: "/usr/bin", PAGER: undefined });
    expect(env).toMatchObject({
      FX_HOME: "/profiles/a",
      FX_DISABLE_KEYCHAIN: "1",
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0",
      PAGER: "cat",
      GIT_PAGER: "cat",
    });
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

    const custom: NodeJS.ProcessEnv = {
      GH_PROMPT_DISABLED: "0",
      GIT_TERMINAL_PROMPT: "1",
      PAGER: "less -R",
      GIT_PAGER: "",
    };
    const preserved = fxEnv("/profiles/a", custom);
    expect(preserved.GH_PROMPT_DISABLED).toBe("0");
    expect(preserved.GIT_TERMINAL_PROMPT).toBe("1");
    expect(preserved.PAGER).toBe("less -R");
    expect(preserved.GIT_PAGER).toBe("");
    expect(nonInteractiveCliEnvEntries(custom)).toEqual([]);

    const partial = nonInteractiveCliEnvEntries({ GH_PROMPT_DISABLED: "0", GIT_PAGER: "delta" });
    expect(partial.map((e) => [e.name, e.value])).toEqual([
      ["GIT_TERMINAL_PROMPT", "0"],
      ["PAGER", "cat"],
    ]);
  });
});

describe("Google OAuth link and callback", () => {
  it("extracts the consent link only once it is complete", () => {
    expect(parseAuthorizationUrl(AUTH_URL)).toBeNull(); // still streaming
    const link = parseAuthorizationUrl(LOGIN_BANNER);
    expect(link).toEqual({
      url: expect.stringContaining("https://accounts.google.com/o/oauth2/v2/auth?"),
      state: "STATE123",
      redirectUri: "http://127.0.0.1:48603/oauth2callback",
    });
    expect(parseAuthorizationUrl(`${AUTH_URL.replace("127.0.0.1", "evil.example")}\n`)).toBeNull();
  });

  it("accepts only the callback that belongs to this attempt", () => {
    const link = parseAuthorizationUrl(LOGIN_BANNER)!;
    expect(callbackLine(link, `  ${CALLBACK}\n`)).toBe(CALLBACK);
    expect(() => callbackLine(link, CALLBACK.replace("STATE123", "OTHER"))).toThrow(/another sign-in attempt/u);
    expect(() => callbackLine(link, CALLBACK.replace("48603", "50000"))).toThrow(/another sign-in attempt/u);
    expect(() =>
      callbackLine(link, "http://127.0.0.1:48603/oauth2callback?state=STATE123&error=access_denied"),
    ).toThrow(/access_denied/u);
    expect(() => callbackLine(link, "4/0Agood")).toThrow(/full address/u);
    expect(() => callbackLine(link, "https://example.com/oauth2callback?state=STATE123&code=x")).toThrow(/full address/u);
    expect(() => callbackLine(link, "http://127.0.0.1:48603/oauth2callback?state=STATE123")).toThrow(/full address/u);
  });
});

describe("FxLoginSession", () => {
  it("surfaces the link, sends the pasted callback and succeeds when fx exits 0", async () => {
    const child = fakeChild();
    const changes = vi.fn();
    const session = startFxGoogleLogin({ command: "fx", fxHome: "/x", spawnLogin: () => child, onChange: changes });
    expect(session.snapshot()).toMatchObject({ phase: "starting", authorizationUrl: null });
    child.stdout.write(LOGIN_BANNER.slice(0, 80));
    await flush();
    expect(session.snapshot().authorizationUrl).toBeNull();
    child.stdout.write(LOGIN_BANNER.slice(80));
    await session.waitForLink(1_000);
    expect(session.snapshot()).toMatchObject({ phase: "waiting", authorizationUrl: expect.stringContaining("state=STATE123") });

    expect(() => session.submit("nope")).toThrow();
    session.submit(CALLBACK);
    await flush();
    expect(child.written).toBe(`${CALLBACK}\n`);
    expect(session.snapshot().phase).toBe("verifying");
    child.stdout.write("Ignored callback URL for a different sign-in attempt. Paste the current callback URL or finish in the browser.\n");
    await flush();
    expect(session.snapshot()).toMatchObject({ phase: "waiting", message: expect.stringContaining("Ignored callback URL") });

    child.exit(0);
    expect(await session.done).toMatchObject({ phase: "succeeded" });
    expect(changes).toHaveBeenCalled();
  });

  it("reports fx's failure line", async () => {
    const child = fakeChild();
    const session = startFxGoogleLogin({ command: "fx", fxHome: "/x", spawnLogin: () => child });
    child.stdout.write(LOGIN_BANNER);
    child.stderr.write("fx login: failed to sign in\n");
    await flush();
    child.exit(1);
    expect(await session.done).toEqual({
      phase: "failed",
      authorizationUrl: expect.any(String),
      message: "Google sign-in failed: Failed to sign in",
    });
  });

  it("cancels with SIGTERM, escalates to SIGKILL, and times out", async () => {
    const polite = fakeChild();
    const a = startFxGoogleLogin({ command: "fx", fxHome: "/x", spawnLogin: () => polite });
    await a.cancel();
    expect(polite.signals).toEqual(["SIGTERM"]);
    expect(await a.done).toMatchObject({ phase: "cancelled" });

    const stubborn = fakeChild({ stubborn: true });
    const b = startFxGoogleLogin({ command: "fx", fxHome: "/x", spawnLogin: () => stubborn, killGraceMs: 10, killWaitMs: 10 });
    await b.cancel();
    expect(stubborn.signals).toEqual(["SIGTERM", "SIGKILL"]);

    const slow = fakeChild();
    const c = startFxGoogleLogin({ command: "fx", fxHome: "/x", spawnLogin: () => slow, timeoutMs: 20 });
    expect(await c.done).toMatchObject({ phase: "failed", message: "Sign-in timed out after 1 minute." });
    expect(slow.signals).toContain("SIGTERM");
  });

  it("drives a real `fx login google` process: env, stdin, and process-group kill", async () => {
    const bin = await tmpDir("fx-bin-");
    const fxHome = await tmpDir("fx-home-");
    const fx = await writeExecutable(
      path.join(bin, "fx"),
      [
        "#!/bin/sh",
        '[ "$1 $2" = "login google" ] || exit 9',
        '[ "$FX_DISABLE_KEYCHAIN" = "1" ] || exit 8',
        `printf 'Open this URL to sign in with Google:\\n%s\\n\\nWaiting for browser authorization...\\n' '${AUTH_URL}'`,
        "read line",
        'case "$line" in *code=4/0Agood*) echo ok > "$FX_HOME/google-auth.json"; exit 0;; esac',
        "exit 1",
      ].join("\n"),
    );
    const session = startFxGoogleLogin({ command: fx, fxHome });
    await session.waitForLink(5_000);
    session.submit(CALLBACK);
    expect(await session.done).toMatchObject({ phase: "succeeded" });
    expect((await statCredential(fxHome)).present).toBe(true);

    // A child that ignores stdin forever is still torn down with its process group.
    const hung = await writeExecutable(path.join(bin, "hung"), "#!/bin/sh\nsleep 30 &\nwait\n");
    const stuck = startFxGoogleLogin({ command: hung, fxHome });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await stuck.cancel();
    expect(await stuck.done).toMatchObject({ phase: "cancelled" });
  });
});

describe("copyFxSession", () => {
  async function makeSession(fxHome: string, id: string, log: string) {
    const dir = sessionDir(fxHome, id);
    await mkdir(path.join(dir, "blobs"), { recursive: true });
    await writeFile(path.join(dir, "log.jsonl"), log);
    await writeFile(path.join(dir, "blobs", "b1"), "blob");
    await writeFile(path.join(dir, "lock"), "1271211\n");
  }

  it("copies the session folder with a fresh empty lock, and never replaces a target session", async () => {
    const from = await tmpDir("fx-from-");
    const to = await tmpDir("fx-to-");
    await makeSession(from, "nJ_nzCOt7Esn", "log-a");
    expect(await copyFxSession({ sessionId: "nJ_nzCOt7Esn", fromHome: from, toHome: to })).toEqual({
      copied: true,
      skipped: null,
    });
    const target = sessionDir(to, "nJ_nzCOt7Esn");
    expect(await readFile(path.join(target, "log.jsonl"), "utf8")).toBe("log-a");
    expect(await readFile(path.join(target, "blobs", "b1"), "utf8")).toBe("blob");
    expect(await readFile(path.join(target, "lock"), "utf8")).toBe("");
    expect((await stat(target)).mode & 0o777).toBe(0o700);

    await writeFile(path.join(sessionDir(from, "nJ_nzCOt7Esn"), "log.jsonl"), "log-newer-source");
    expect(await copyFxSession({ sessionId: "nJ_nzCOt7Esn", fromHome: from, toHome: to })).toMatchObject({
      skipped: "target-exists",
    });
    expect(await readFile(path.join(target, "log.jsonl"), "utf8")).toBe("log-a");
  });

  it("refuses unsafe ids, same-profile copies and missing sources", async () => {
    const from = await tmpDir("fx-from-");
    const to = await tmpDir("fx-to-");
    expect(await copyFxSession({ sessionId: "../etc", fromHome: from, toHome: to })).toMatchObject({ skipped: "invalid-id" });
    expect(await copyFxSession({ sessionId: "abc", fromHome: from, toHome: from })).toMatchObject({ skipped: "same-home" });
    expect(await copyFxSession({ sessionId: "abc", fromHome: from, toHome: to })).toMatchObject({ skipped: "missing-source" });
    await makeSession(from, "abc", "x");
    const controller = new AbortController();
    controller.abort();
    expect(await copyFxSession({ sessionId: "abc", fromHome: from, toHome: to, signal: controller.signal })).toEqual({
      copied: false,
      skipped: null,
    });
    await expect(stat(sessionDir(to, "abc"))).rejects.toThrow();
  });
});
