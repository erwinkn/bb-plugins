// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectGlyph, projectIcon } from "../components/project-glyph";
import { projectHueStep } from "../lib/project-hue";

afterEach(cleanup);

describe("pinned thread icons", () => {
  const shapes = ["cube", "layers", "diamond", "prism", "pyramid"];

  it("uses only the five solids even for titles with former keyword matches", () => {
    const titles = ["Backend", "Infra", "Architecture", "Mobile", "Security", "Bug", "Tools", "CLI", "Config"];
    expect(new Set(titles.map((title) => projectIcon(title)))).toEqual(new Set(shapes));
  });

  it.each([...shapes, "globe", "sparkles", "bug"])("honors explicit %s overrides", (icon) => {
    const { container } = render(<ProjectGlyph name="Infra" icon={` ${icon.toUpperCase()} `} />);
    expect(container.querySelector("svg")?.dataset.projectIcon).toBe(icon);
  });

  it("ignores unknown overrides and inherited property names", () => {
    expect(projectIcon("Backend", "unknown")).toBe(projectIcon("Backend"));
    expect(projectIcon("Backend", "constructor")).toBe(projectIcon("Backend"));
  });

  it("gives stable, distinct icons to titles with the same default hue", () => {
    const titles = ["Quasar", "Notebook", "Forest", "Moon"];
    expect(titles.map(projectHueStep)).toEqual([0, 0, 0, 0]);
    expect(titles.map((title) => projectIcon(title))).toEqual([
      "layers", "prism", "pyramid", "diamond",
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
