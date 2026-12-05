import { describe, expect, it } from "vitest";
import { appContract } from "../src/contract.js";

describe("RPC inputs", () => {
  // `bb plugin rpc call` sends null when given no input.
  it("read-only and refresh methods accept null, empty object, and valid options", () => {
    for (const input of [null, {}]) {
      expect(appContract.status.input.safeParse(input).success).toBe(true);
      expect(appContract.refreshUsage.input.safeParse(input).success).toBe(true);
    }
    expect(appContract.refreshUsage.input.safeParse({ accountId: "default", force: true }).success).toBe(true);
    expect(appContract.signInStart.input.safeParse({}).success).toBe(true);
    expect(appContract.signInStart.input.safeParse({ label: "Work" }).success).toBe(true);
    expect(appContract.signInStart.input.safeParse({ accountId: "default" }).success).toBe(true);
    expect(appContract.updateAccount.input.safeParse({ accountId: "default", enabled: false }).success).toBe(true);
    expect(appContract.updateAccount.input.safeParse({ accountId: "default", label: "Main" }).success).toBe(true);
    expect(appContract.removeAccount.input.safeParse({ accountId: "default" }).success).toBe(true);
  });

  it("rejects stray fields and wrong types", () => {
    expect(appContract.refreshUsage.input.safeParse({ force: "yes" }).success).toBe(false);
    expect(appContract.refreshUsage.input.safeParse({ other: 1 }).success).toBe(false);
    expect(appContract.status.input.safeParse({ other: 1 }).success).toBe(false);
    expect(appContract.updateAccount.input.safeParse({ accountId: "" }).success).toBe(false);
    expect(appContract.removeAccount.input.safeParse({}).success).toBe(false);
  });
});
