import { describe, expect, it, vi } from "vitest";
import { githubGraphQl } from "../server/github";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

describe("githubGraphQl", () => {
  it("caches the auth token across calls and retries once on 401", async () => {
    let tokenSeq = 0;
    const token = vi.fn(async () => `tok_${++tokenSeq}`);
    const fakeFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: { ok: 1 } }))
      .mockResolvedValueOnce(jsonResponse({ data: { ok: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ data: { ok: 3 } }));

    const gql = githubGraphQl(token, { fetch: fakeFetch });
    expect(await gql("query { a }", {}, 5_000)).toEqual({ ok: 1 });
    expect(await gql("query { b }", {}, 5_000)).toEqual({ ok: 2 });
    expect(token).toHaveBeenCalledTimes(1);

    // 401 triggers one token refresh and succeeds
    expect(await gql("query { c }", {}, 5_000)).toEqual({ ok: 3 });
    expect(token).toHaveBeenCalledTimes(2);
    expect(fakeFetch).toHaveBeenCalledTimes(4);
  });

  it("throws a clear error on double 401 and on rate-limit exhaustion", async () => {
    const gql401 = githubGraphQl(async () => "bad", {
      fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ message: "Bad credentials" }, { status: 401 })),
    });
    await expect(gql401("query {}", {}, 5_000)).rejects.toThrow("GitHub refused the token (401)");

    const gqlRateLimit = githubGraphQl(async () => "tok", {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          { message: "API rate limit exceeded" },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor(Date.UTC(2026, 11, 13, 18, 30) / 1000)),
            },
          },
        ),
      ),
    });
    await expect(gqlRateLimit("query {}", {}, 5_000)).rejects.toThrow("18:30 UTC");
  });

  it("rejects on GraphQL errors by default but allows partial data when allowPartial is true", async () => {
    const partial = () =>
      jsonResponse({
        data: { viewer: { login: "me" }, p0: null, p1: { id: "PR_2" } },
        errors: [{ message: "Could not resolve to a node with the global id of 'PR_1'" }],
      });
    const gql = githubGraphQl(async () => "tok", {
      fetch: vi.fn<typeof fetch>().mockImplementation(async () => partial()),
    });

    await expect(gql("query {}", {}, 5_000)).rejects.toThrow("Could not resolve to a node");
    expect(await gql("query {}", {}, 5_000, { allowPartial: true })).toEqual({
      viewer: { login: "me" },
      p0: null,
      p1: { id: "PR_2" },
    });

    // When every non-viewer alias is null alongside GraphQL errors, even allowPartial must throw
    const allNullGql = githubGraphQl(async () => "tok", {
      fetch: vi.fn<typeof fetch>().mockImplementation(async () =>
        jsonResponse({
          data: { viewer: { login: "me" }, p0: null, p1: null },
          errors: [{ message: "API rate limit exceeded" }],
        }),
      ),
    });
    await expect(allNullGql("query {}", {}, 5_000, { allowPartial: true })).rejects.toThrow(
      "API rate limit exceeded",
    );
  });

  it("reports a clean timeout error when fetch aborts", async () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "TimeoutError" });
    const gql = githubGraphQl(async () => "tok", {
      fetch: vi.fn<typeof fetch>().mockRejectedValue(abortErr),
    });
    await expect(gql("query {}", {}, 2_000)).rejects.toThrow("GitHub didn't answer within 2 s");
  });
});
