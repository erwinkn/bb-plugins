import { projectHueStep } from "../lib/project-hue";

// Drive tokens and the sidebar's original names share the eight hue steps.
const colorSteps = new Map([
  ["blue", 0],
  ["violet", 1],
  ["pink", 2],
  ["red", 3], ["rose", 3],
  ["orange", 4], ["amber", 4],
  ["yellow", 5],
  ["green", 6], ["emerald", 6],
  ["teal", 7], ["cyan", 7],
]);

// Draw at the final size. Cutouts let the row background show through on
// hover and selection. Keep the order stable for titles without a keyword.
const glyphs = {
  cube: <path d="M8 1 14.4 4.4 8 7.7 1.6 4.4Z M1.5 5.6 7.45 8.8V15L1.5 11.6Z M14.5 5.6 8.55 8.8V15L14.5 11.6Z" />,
  layers: <path d="M8 1 15 4.5 8 8 1 4.5Z M1 8l2.2-1.1L8 9.3l4.8-2.4L15 8l-7 3.5Z M1 11.5l2.2-1.1L8 12.8l4.8-2.4 2.2 1.1L8 15Z" />,
  shield: <path d="M8 1Q11 2.8 14 3v4q0 5.3-6 8-6-2.7-6-8V3q3-.2 6-2Z M4.5 8l2.6 2.6 4.5-4.5-1.1-1.1-3.4 3.4-1.5-1.5Z" />,
  server: (
    <>
      <path d="M3 2h10q2 0 2 2v1.5q0 2-2 2H3q-2 0-2-2V4q0-2 2-2Z M3 4v1.5h2V4Z" />
      <path d="M3 8.5h10q2 0 2 2V12q0 2-2 2H3q-2 0-2-2v-1.5q0-2 2-2Z M3 10.5V12h2v-1.5Z" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="3.5" rx="6" ry="2.5" />
      <path d="M2 5.7c2.6 2.1 9.4 2.1 12 0v2.1c0 3.4-12 3.4-12 0Z M2 10.1c2.6 2.1 9.4 2.1 12 0v2.4c0 3.4-12 3.4-12 0Z" />
    </>
  ),
  bug: (
    <>
      <path d="M5 5a3 3 0 0 1 6 0Z M4 6h8v4a4 4 0 0 1-3.4 4V9H7.4v5A4 4 0 0 1 4 10Z" />
      <path fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" d="M5.5 1.5 7 3m2 0 1.5-1.5M2 5q0 2 2 2M1.5 9H4m-2 4q0-2 2.5-2M14 5q0 2-2 2m2.5 2H12m2 4q0-2-2.5-2" />
    </>
  ),
  wrench: <path d="M14.7 4.4a4.9 4.9 0 0 1-6 6.2l-3.8 3.8a2.33 2.33 0 0 1-3.3-3.3l3.8-3.8a4.9 4.9 0 0 1 6.2-6L8.4 4.5l.5 2.6 2.6.5Z M2.5 12.7a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0" />,
  compass: (
    <>
      <path d="M8 1a7 7 0 1 0 0 14A7 7 0 1 0 8 1Z M11.9 4.1 9.7 9.7 4.1 11.9 6.3 6.3Z" />
      <circle cx="8" cy="8" r="1" />
    </>
  ),
  lock: <path d="M4 6V5a4 4 0 0 1 8 0v1q2 0 2 2v5q0 2-2 2H4q-2 0-2-2V8q0-2 2-2Z M6 6h4V5a2 2 0 0 0-4 0Z M7.25 10.7a1.4 1.4 0 1 1 1.5 0v1.8h-1.5Z" />,
  blocks: (
    <>
      <rect x="1.5" y="2" width="5.5" height="5.5" rx="1" />
      <rect x="1.5" y="9" width="5.5" height="5.5" rx="1" />
      <rect x="8.5" y="9" width="5.5" height="5.5" rx="1" />
      <rect x="9" y="1.5" width="5.5" height="5.5" rx="1" transform="rotate(30 11.75 4.25)" />
    </>
  ),
  sparkles: <path d="M6.5 2Q8 7 12.5 8.5 8 10 6.5 15 5 10 .5 8.5 5 7 6.5 2Z M12 0l.9 2.6 2.6.9-2.6.9L12 7l-.9-2.6-2.6-.9 2.6-.9Z M13 10l.7 1.8 1.8.7-1.8.7L13 15l-.7-1.8-1.8-.7 1.8-.7Z" />,
  sliders: (
    <>
      <path d="M1 2.25h14v1.5H1zM1 7.25h14v1.5H1zM1 12.25h14v1.5H1z" />
      <circle cx="5" cy="3" r="2.25" />
      <circle cx="11" cy="8" r="2.25" />
      <circle cx="6" cy="13" r="2.25" />
    </>
  ),
  rocket: <path d="M15 1q0 6-4 9v2l-3 3-1-3-3-3-3-1 3-3h2q3-4 9-4Z M8.75 5.75a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0 M4 11q-2 0-3 4 4-1 4-3Z" />,
  terminal: <path d="M3 2h10q2 0 2 2v8q0 2-2 2H3q-2 0-2-2V4q0-2 2-2Z M3.2 5.5 5.7 8l-2.5 2.5 1.1 1.1L7.9 8 4.3 4.4Z M8 10v1.5h4.5V10Z" />,
  flame: <path d="M7 1q4 2 4.5 6l1.7-1.5C16 12 12 15 8 15 3 15 0 10 4 5l1 2q2.5-2 2-6Z M8 8c0 2-2 2.5-2 4a2 2 0 0 0 4 0q0-2-2-4Z" />,
  globe: (
    <g fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="8" cy="8" r="6.25" />
      <ellipse cx="8" cy="8" rx="2.7" ry="6.25" />
      <path d="M2 8h12" />
    </g>
  ),
};
type Glyph = keyof typeof glyphs;
const names = Object.keys(glyphs) as Glyph[];

// Match stems at word starts (so "infrastructure" isn't "structure"),
// keeping short hints like "ui" and "cli" out of "build" and "client".
const hints: [RegExp, Glyph][] = [
  [/\b(structure|arch\b|architect|platform)/, "layers"],
  [/\b(infra|(?:dev)?ops\b|operations|deploy|cloud|server)/, "server"],
  [/\b(backend|apis?\b|data|db\b)/, "database"],
  [/\b(bug|(?:hot)?fix|triage)/, "bug"],
  [/\b(security|auth|cyber)/, "shield"],
  [/\b(coffre|vault|secret|passkey|keys?\b)/, "lock"],
  [/\b(product|design|ux\b|ui\b|roadmap)/, "compass"],
  [/\b(refactor|cleanup|debt|perf|tool)/, "wrench"],
  [/\b(plugin|extension|module)/, "blocks"],
  [/\b(config|setup|settings|dotfiles)/, "sliders"],
  [/\b(mobile|apps?\b|ios\b|android)/, "rocket"],
  [/\b(cli\b|shell|term\b|terminal)/, "terminal"],
];

export function projectIcon(name: string, icon?: string | null): Glyph {
  const override = icon?.trim().toLowerCase();
  if (override && Object.hasOwn(glyphs, override)) return override as Glyph;

  const title = name.toLowerCase().replaceAll("_", " ");
  for (const [pattern, glyph] of hints) {
    if (pattern.test(title)) return glyph;
  }

  // Mix the high bits of a separate hash to avoid pairing icons with the
  // low bits of the FNV hash used for color.
  let hash = 5381;
  for (let i = 0; i < name.length; i++) {
    hash = Math.imul(hash, 33) ^ name.charCodeAt(i);
  }
  const fraction = (Math.imul(hash, 0x9e3779b1) >>> 0) / 2 ** 32;
  return names[Math.floor(fraction * names.length)]!;
}

export function ProjectGlyph({
  name,
  color,
  icon,
}: {
  name: string;
  color?: string | null;
  icon?: string | null;
}) {
  const step = colorSteps.get(color ?? "");
  const glyph = projectIcon(name, icon);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-4 shrink-0"
      fill="currentColor"
      fillRule="evenodd"
      style={step === undefined && color ? { color } : undefined}
      data-project-hue={step ?? projectHueStep(name)}
      data-project-icon={glyph}
    >
      {glyphs[glyph]}
    </svg>
  );
}
