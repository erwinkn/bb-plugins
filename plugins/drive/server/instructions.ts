/** How many top-level names a drive's line lists, and in how many characters at most. */
export const LIST_MAX = 12;
export const LIST_CHARS = 400;

/** "a.md, notes/ (+3 more)", or "empty so far". Never contents. */
export function describeTop(names: string[] | null): string {
  if (!names?.length) return "Empty so far.";
  const shown: string[] = [];
  let used = 0;
  for (const name of names.slice(0, LIST_MAX)) {
    // A file name is anyone's text: no control characters reach the instructions.
    const clean = name.replace(/[\u0000-\u001f\u007f]/gu, "?");
    const item = clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
    if ((used += item.length + 2) > LIST_CHARS) break;
    shown.push(item);
  }
  const more = names.length - shown.length;
  return `Top level: ${shown.join(", ")}${more ? ` (+${more} more)` : ""}.`;
}

/** The section every thread's instructions carry: both drives' folders and what is in them. */
export function driveInstructions(drives: {
  threadPath: string;
  threadTop: string[] | null;
  project?: { name: string; description?: string } | null;
  projectPath: string | null;
  projectTop: string[] | null;
}): string {
  const lines = [
    "Shared drives: plain folders on the BB server's machine, outside git. Read and write them with your normal file tools (no commit) to share plans, docs, handoffs and screenshots with your parent, child and sibling threads.",
    `- Thread Drive: ${drives.threadPath}/ — shared by this thread's whole family (its root thread and every thread spawned under it). ${describeTop(drives.threadTop)}`,
  ];
  if (drives.projectPath) {
    const project = drives.project;
    const shared = project
      ? `shared across repos in ${JSON.stringify(project.name)}.${project.description ? ` ${JSON.stringify(project.description)}` : ""}`
      : "shared by every thread in this BB project: lasting plans, docs, designs and decisions.";
    lines.push(
      `- Project Drive: ${drives.projectPath}/ — ${shared} ${describeTop(drives.projectTop)}`,
    );
  }
  return lines.join("\n");
}
