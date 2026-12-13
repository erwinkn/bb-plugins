// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectGlyph, projectIcon } from "../components/project-glyph";
import { projectHueStep } from "../lib/project-hue";

afterEach(cleanup);

describe("pinned thread icons", () => {
  it("uses a known Drive icon before keywords and ignores unknown overrides", () => {
    expect(projectIcon("Backend", "CuBe")).toBe("cube");
    expect(projectIcon("Backend", "unknown")).toBe("database");
    expect(projectIcon("Backend", "constructor")).toBe("database");
    expect(projectIcon("Orbit", "unknown")).toBe(projectIcon("Orbit"));
  });

  it.each([
    ["layers", "Structure", "Architecture", "Platform"],
    ["server", "Infra", "Infrastructure", "DevOps", "Deployments", "Cloud", "Servers"],
    ["database", "Backend", "API", "Data", "DB"],
    ["bug", "Bugs", "Bugfix", "Fixes", "Triage"],
    ["shield", "Security", "Authentication", "Cyber"],
    ["lock", "Coffre", "Vault", "Secrets", "Passkeys", "Key"],
    ["compass", "Product", "Design", "UX", "UI", "Roadmap"],
    ["wrench", "Refactors", "cleanup", "debt", "Performance", "Tools"],
    ["blocks", "bb-plugins", "Extension", "Module"],
    ["sliders", "ai-config", "Setup", "Settings", "dotfiles"],
    ["rocket", "Mobile", "App", "iOS", "Android"],
    ["terminal", "CLI", "Shell", "Term", "Terminal"],
  ])("recognizes %s hints in coordinator titles", (glyph, ...titles) => {
    for (const title of titles) {
      expect(projectIcon(title), title).toBe(glyph);
    }
  });

  it("doesn't read UI in build, CLI in client or arch in search", () => {
    expect(projectIcon("Build_cli")).toBe("terminal");
    expect(projectIcon("Client")).toBe("server");
    expect(projectIcon("Search")).toBe("cube");
  });

  it("gives stable, distinct icons to titles with the same default hue", () => {
    const titles = ["Quasar", "Notebook", "Forest", "Moon"];
    expect(titles.map(projectHueStep)).toEqual([0, 0, 0, 0]);
    expect(titles.map((title) => projectIcon(title))).toEqual([
      "database", "sliders", "terminal", "wrench",
    ]);
  });
});

describe("pinned thread colors", () => {
  it.each([
    ["blue", 0], ["violet", 1], ["pink", 2], ["red", 3],
    ["rose", 3], ["orange", 4], ["amber", 4], ["yellow", 5],
    ["green", 6], ["emerald", 6], ["teal", 7], ["cyan", 7],
  ])("maps %s to the sidebar palette without an inline override", (color, step) => {
    const { container } = render(<ProjectGlyph name="Infra" color={color} />);
    const icon = container.querySelector("svg")!;
    expect(icon.dataset.projectHue).toBe(String(step));
    expect(icon.style.color).toBe("");
  });

  it("keeps literal CSS colors and the existing title hue fallback", () => {
    const { container, rerender } = render(<ProjectGlyph name="Infra" color="#123456" />);
    const icon = container.querySelector("svg")!;
    expect(icon.style.color).toBe("rgb(18, 52, 86)");
    rerender(<ProjectGlyph name="Infra" icon="globe" />);
    expect(icon.dataset.projectHue).toBe(String(projectHueStep("Infra")));
    expect(icon.style.color).toBe("");
  });
});
