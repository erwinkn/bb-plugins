import { describe, expect, it } from "vitest";
import { canonicalPrUrl, parsePrRef } from "../server/pr-ref";

describe("parsePrRef", () => {
  it("parses canonical GitHub PR URLs with optional path/query/fragment", () => {
    expect(parsePrRef("https://github.com/Acme/App/pull/42")).toEqual({
      url: "https://github.com/acme/app/pull/42",
      owner: "acme",
      name: "app",
      repo: "acme/app",
      number: 42,
    });
    expect(parsePrRef("http://www.github.com/Acme/App.js/pull/007/files?w=1#diff")).toEqual({
      url: "https://github.com/acme/app.js/pull/7",
      owner: "acme",
      name: "app.js",
      repo: "acme/app.js",
      number: 7,
    });
  });

  it("parses owner/repo#number shorthand", () => {
    expect(parsePrRef("  Get-BB/bb-plugins#188  ")).toEqual({
      url: "https://github.com/get-bb/bb-plugins/pull/188",
      owner: "get-bb",
      name: "bb-plugins",
      repo: "get-bb/bb-plugins",
      number: 188,
    });
  });

  it("rejects invalid references and non-positive PR numbers", () => {
    expect(parsePrRef("owner/repo#0")).toBeNull();
    expect(parsePrRef("https://github.com/owner/repo/issues/12")).toBeNull();
    expect(parsePrRef("#12")).toBeNull();
    expect(parsePrRef("not-a-pr")).toBeNull();
    expect(canonicalPrUrl("https://gitlab.com/a/b/pull/1")).toBeNull();
  });
});
