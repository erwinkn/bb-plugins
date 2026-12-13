// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetQueryClient } from "../lib/query";
import type { DriveProject } from "../shared/projects";
import { PROJECTS_CHANGED } from "../shared/signal";
import { handlers } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const section = app.settingsSections.find((s) => s.id === "projects")!;
const existing = {
  id: "lab",
  name: "Lab",
  color: "#bad",
  description: "Experiments",
  icon: "Star",
  repoIds: ["repo_a"],
};

function render() {
  let projects: DriveProject[] = [existing];
  const listProjects = () => ({ version: 1, projects, threadProjects: {}, threadAppearance: {} });
  const saveProject = vi.fn((project: DriveProject) => {
    projects = [...projects.filter((p) => p.id !== project.id), project];
    return listProjects();
  });
  const deleteProject = vi.fn(({ id }: { id: string }) => {
    projects = projects.filter((p) => p.id !== id);
    return listProjects();
  });
  const slot = renderSlot(
    section,
    {},
    {
      rpc: handlers({
        listProjects,
        saveProject,
        deleteProject,
        listBbRepos: () => ({
          repos: [
            { id: "repo_a", name: "Market" },
            { id: "repo_b", name: "Custody" },
          ],
        }),
      }),
    },
  );
  return { slot, saveProject, deleteProject };
}
afterEach(() => {
  cleanup();
  resetQueryClient();
  vi.restoreAllMocks();
});

describe("Projects settings", () => {
  it("lists project details and creates a project with an editable slug, a swatch, and transferred repos", async () => {
    const { slot, saveProject } = render();
    expect(section.title).toBe("Projects");
    expect(await slot.findByText("Experiments")).toBeTruthy();
    expect(slot.getByText("Market")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "New project" }));
    const name = slot.getByLabelText("Name");
    const id = slot.getByLabelText("Project ID") as HTMLInputElement;
    const submit = slot.getByRole("button", { name: "Create project" }) as HTMLButtonElement;
    expect(document.activeElement).toBe(name);
    fireEvent.change(name, { target: { value: "  Équisafe Market!" } });
    expect(id.value).toBe("equisafe-market");
    for (const value of ["../oops", "lab"]) {
      fireEvent.change(id, { target: { value } });
      expect(submit.disabled).toBe(true);
      expect(slot.getByRole("alert")).toBeTruthy();
    }
    fireEvent.change(id, { target: { value: "eqs" } });
    fireEvent.change(name, { target: { value: "Equisafe" } });
    expect(id.value).toBe("eqs");
    expect(slot.getAllByRole("radio")).toHaveLength(8);
    fireEvent.click(slot.getByRole("radio", { name: "violet" }));
    fireEvent.change(slot.getByLabelText("Description"), { target: { value: "Shared context" } });
    fireEvent.click(slot.getByRole("checkbox", { name: /Market Lab/ }));
    expect(slot.getByText("Moves from Lab")).toBeTruthy();
    fireEvent.click(slot.getByRole("checkbox", { name: "Custody" }));
    fireEvent.click(submit);
    await slot.findByText("Equisafe");
    expect(saveProject).toHaveBeenCalledWith({
      id: "eqs",
      name: "Equisafe",
      color: "violet",
      description: "Shared context",
      repoIds: ["repo_a", "repo_b"],
    });
  });

  it("locks an existing ID, retains hex colors and icons, and confirms that deletion keeps files", async () => {
    const { slot, saveProject, deleteProject } = render();
    fireEvent.click(await slot.findByRole("button", { name: "Edit Lab" }));
    expect((slot.getByLabelText("Project ID") as HTMLInputElement).readOnly).toBe(true);
    fireEvent.change(slot.getByLabelText("Name"), { target: { value: "Renamed" } });
    fireEvent.click(slot.getByRole("checkbox", { name: "Market" }));
    fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await slot.findByRole("button", { name: "Edit Renamed" }));
    expect(saveProject).toHaveBeenCalledWith({ ...existing, name: "Renamed", repoIds: [] });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const remove = slot.getByRole("button", { name: "Delete project" });
    fireEvent.click(remove);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("stay on disk"));
    expect(deleteProject).not.toHaveBeenCalled();
    fireEvent.click(remove);
    await slot.findByText("No projects yet");
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "New project" }));
    expect(deleteProject).toHaveBeenCalledWith({ id: "lab" });
  });

  it("keeps failed edits for retry, cancels with Escape and updates from realtime", async () => {
    const { slot, saveProject } = render();
    fireEvent.click(await slot.findByRole("button", { name: "Edit Lab" }));
    saveProject.mockImplementationOnce(() => {
      throw Error("Write failed");
    });
    fireEvent.click(slot.getByRole("button", { name: "Save changes" }));
    expect((await slot.findByRole("alert")).textContent).toContain("Write failed");
    fireEvent.keyDown(slot.getByLabelText("Name"), { key: "Escape" });
    expect(slot.queryByRole("form")).toBeNull();
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "Edit Lab" }));
    saveProject({ ...existing, name: "Updated" });
    await slot.behavior.emitRealtime(PROJECTS_CHANGED, { at: Date.now() });
    await waitFor(() => expect(slot.getByText("Updated")).toBeTruthy());
  });
});
