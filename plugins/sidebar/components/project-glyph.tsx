import { projectHueStep } from "../lib/project-hue";

// Named colors are in the same order as the sidebar hue wheel.
const colors = [
  "blue",
  "violet",
  "pink",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
];

export function ProjectGlyph({
  name,
  color,
}: {
  name: string;
  color?: string | null;
}) {
  const step = colors.indexOf(color ?? "");
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-4 shrink-0"
      fill="currentColor"
      style={step < 0 && color ? { color } : undefined}
      data-project-hue={step < 0 ? projectHueStep(name) : step}
    >
      <path d="M8 1 14.4 4.4 8 7.7 1.6 4.4Z M1.5 5.6 7.45 8.8V15L1.5 11.6Z M14.5 5.6 8.55 8.8V15L14.5 11.6Z" />
    </svg>
  );
}
