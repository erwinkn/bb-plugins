// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  mergeAdvisorConfig,
  type AdvisorConfigSetInput,
  type AdvisorConfigView,
} from "./src/advisor-config.js";
import type { PoolStatus } from "./src/contracts.js";

const app = await loadPluginApp(() => import("./app"));
afterEach(() => {
  cleanup();
});

function poolStatus(): PoolStatus {
  return {
    route: "/api/v1/plugins/account-pool-local/http",
    enabledAccountCount: 0,
    inFlight: 0,
    accepting: true,
    hosts: [],
    accounts: [],
    routing: { claude: true, codex: true },
  };
}

function advisorView(overrides: Partial<AdvisorConfigView> = {}): AdvisorConfigView {
  return {
    routes: { claude: false, codex: false },
    maxUtilization: null,
    effectiveMaxUtilization: 0.98,
    error: null,
    ...overrides,
  };
}

function render(
  rpc: Record<string, (input: never) => object | null | Promise<object | null>> = {},
) {
  return renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        "status.get": () => poolStatus(),
        "config.get": () => ({
          anthropicUpstreamBaseUrl: "https://api.anthropic.com",
          codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
          switchThreshold: 0.98,
          claudeMainCacheTtl: "1h",
          sessionAffinityIdleMinutes: 60,
        }),
        "advisor.get": () => advisorView(),
        ...rpc,
      },
      openUrl: () => true,
    },
  );
}

async function input(slot: ReturnType<typeof render>, label: string) {
  const element = await slot.findByLabelText(label);
  if (!(element instanceof HTMLInputElement)) throw new Error(`${label} is not an input`);
  return element;
}

describe("Advisor route settings", () => {
  it("turns one route on and validates the reserve", async () => {
    let view = advisorView();
    const slot = render({
      "advisor.get": () => view,
      "advisor.set": (update: { routes?: { claude?: boolean }; maxUtilization?: number | null }) => {
        view = advisorView({
          routes: { claude: update.routes?.claude ?? view.routes.claude, codex: false },
          maxUtilization: update.maxUtilization === undefined ? view.maxUtilization : update.maxUtilization,
        });
        return view;
      },
    });
    const claude = await slot.findByRole("switch", { name: "Advisor claude route" });
    await waitFor(() => expect((claude as HTMLButtonElement).disabled).toBe(false));
    expect(claude.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(claude);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({ method: "advisor.set", input: { routes: { claude: true } } }),
    );
    await waitFor(() => expect(claude.getAttribute("aria-checked")).toBe("true"));
    const reserve = await input(slot, "Advisor quota reserve");
    fireEvent.change(reserve, { target: { value: "1.5" } });
    fireEvent.blur(reserve);
    expect(await slot.findByText("Must be at most 1.")).toBeTruthy();
    fireEvent.change(reserve, { target: { value: "0.9" } });
    fireEvent.blur(reserve);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({ method: "advisor.set", input: { maxUtilization: 0.9 } }),
    );
  });

  it("shows a rejected reserve and an invalid stored record", async () => {
    const slot = render({
      "advisor.get": () =>
        advisorView({ error: "Stored advisor-config is invalid, so advisor routes are off: routes: Unrecognized key: \"gemini\"" }),
      // The real handler's merge, so the test sees the error the backend actually throws.
      "advisor.set": (update: AdvisorConfigSetInput) => {
        mergeAdvisorConfig({ ok: false, error: "bad" }, update, 0.9);
        return advisorView();
      },
    });
    expect(await slot.findByText(/Stored advisor-config is invalid/u)).toBeTruthy();
    const reserve = await input(slot, "Advisor quota reserve");
    await waitFor(() => expect(reserve.disabled).toBe(false));
    fireEvent.change(reserve, { target: { value: "0.95" } });
    fireEvent.blur(reserve);
    expect(await slot.findByText("Must be at most switchThreshold (0.9).")).toBeTruthy();
  });
});
