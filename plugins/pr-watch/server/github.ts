/**
 * GitHub GraphQL client over `fetch`, authenticated via `gh auth token` read
 * once and refreshed on 401 so polling never spawns a subprocess on every tick.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GithubErrorKind = "auth" | "rate-limit" | "timeout" | "network" | "http" | "graphql";

export class GithubGraphQlError extends Error {
  constructor(
    message: string,
    readonly kind: GithubErrorKind,
  ) {
    super(message);
    this.name = "GithubGraphQlError";
  }
}

/** Runs one GraphQL query and resolves its `data`, failing after `timeoutMs`. */
export type GraphQl = (
  query: string,
  variables: Record<string, unknown>,
  timeoutMs: number,
  options?: { allowPartial?: boolean },
) => Promise<unknown>;

const ENDPOINT = "https://api.github.com/graphql";
const TOKEN_TIMEOUT_MS = 5_000;

export async function defaultGhToken(): Promise<string> {
  const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: TOKEN_TIMEOUT_MS });
  return stdout.trim();
}

export function githubGraphQl(
  token: () => Promise<string> = defaultGhToken,
  options: { fetch?: typeof fetch } = {},
): GraphQl {
  let cached: Promise<string> | null = null;
  const current = () => {
    if (cached) return cached;
    const read = token().then((value) => {
      const trimmed = value.trim();
      if (!trimmed) {
        throw new GithubGraphQlError(
          "gh auth token printed no token: run `gh auth login` on the BB server",
          "auth",
        );
      }
      return trimmed;
    });
    read.catch(() => {
      if (cached === read) cached = null;
    });
    return (cached = read);
  };

  const post = async (
    query: string,
    variables: Record<string, unknown>,
    deadline: number,
    timeoutMs: number,
  ) => {
    const timedOut = () =>
      new GithubGraphQlError(`GitHub didn't answer within ${Math.ceil(timeoutMs / 1000)} s`, "timeout");
    const used = current();
    const auth = await beforeDeadline(used, deadline, timedOut);
    const left = deadline - Date.now();
    if (left <= 0) throw timedOut();
    let response: Response;
    let text: string;
    try {
      response = await (options.fetch ?? fetch)(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `bearer ${auth}`,
          "content-type": "application/json",
          "user-agent": "bb-pr-watch",
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(left),
      });
      text = await response.text();
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") throw timedOut();
      throw new GithubGraphQlError(
        `couldn't reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
        "network",
      );
    }
    return { response, text, used };
  };

  return async (query, variables, timeoutMs, callOptions) => {
    const deadline = Date.now() + timeoutMs;
    let { response, text, used } = await post(query, variables, deadline, timeoutMs);
    if (response.status === 401) {
      if (cached === used) cached = null;
      ({ response, text } = await post(query, variables, deadline, timeoutMs));
      if (response.status === 401) {
        throw new GithubGraphQlError(
          "GitHub refused the token (401): run `gh auth login` on the BB server",
          "auth",
        );
      }
    }
    return answer(response, text, callOptions?.allowPartial === true);
  };
}

function beforeDeadline<T>(promise: Promise<T>, deadline: number, timedOut: () => Error): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(timedOut());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timedOut()), left);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

interface GraphQlBody {
  data?: unknown;
  errors?: Array<{ message?: unknown }>;
  message?: unknown;
}

function answer(response: Response, text: string, allowPartial: boolean): unknown {
  let body: GraphQlBody | null = null;
  try {
    body = text.trim() ? (JSON.parse(text) as GraphQlBody) : null;
  } catch {
    // Reported below with status and byte count.
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (
    (response.status === 403 || response.status === 429) &&
    response.headers.get("x-ratelimit-remaining") === "0" &&
    reset > 0
  ) {
    throw new GithubGraphQlError(
      `GitHub's API rate limit is used up until ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC`,
      "rate-limit",
    );
  }
  const graphqlError = Array.isArray(body?.errors)
    ? body.errors.map((e) => (typeof e?.message === "string" ? e.message : "")).find(Boolean)
    : undefined;
  if (!response.ok) {
    const message = graphqlError ?? (typeof body?.message === "string" ? body.message : "");
    throw new GithubGraphQlError(
      `GitHub answered HTTP ${response.status}${message ? `: ${message}` : ""}`,
      response.status === 401 ? "auth" : response.status === 429 ? "rate-limit" : "http",
    );
  }
  if (!text.trim()) throw new GithubGraphQlError("GitHub returned an empty answer", "http");
  if (!body || typeof body !== "object") {
    throw new GithubGraphQlError(`GitHub returned malformed JSON (${text.length} bytes)`, "http");
  }
  const hasData = body.data !== null && typeof body.data === "object";
  const hasNonViewerData =
    hasData &&
    Object.entries(body.data as Record<string, unknown>).some(
      ([key, value]) => key !== "viewer" && value !== null && value !== undefined,
    );
  if (Array.isArray(body.errors) && body.errors.length && !(allowPartial && hasNonViewerData)) {
    throw new GithubGraphQlError(
      graphqlError ? `GitHub: ${graphqlError}` : "GitHub returned an error without a message",
      "graphql",
    );
  }
  if (!hasData) throw new GithubGraphQlError("GitHub returned no data", "graphql");
  return body.data;
}
