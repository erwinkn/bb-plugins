import { z } from "zod/mini";

// Shared by the server and the frontend bundle. Keep this file free of
// `@get-bb/plugin-sdk` imports: only `/app` is available to the frontend.

/** Plugin realtime channel carrying one `SyncedPreferenceEntry` per write. */
export const UI_PREFERENCES_CHANNEL = "ui-preferences-changed";

// Project order uses the plugin’s Drive/repository keys. BB’s sectionOrder
// describes a different set of sections and must stay untouched.
export const SYNCED_KEYS = [
  "sidebar.collapsedSections",
  "sidebar.collapsedProjects",
  "sidebar.projectOrder",
  "sidebar.pinOrder",
] as const;
export type SyncedKey = (typeof SYNCED_KEYS)[number];

const revision = z.number().check(z.int(), z.nonnegative());
const collapsedSections = z.array(z.enum(["pinned", "threads"]));
const collapsedProjects = z.array(z.string().check(z.minLength(1)));

const pinOrder = z
  .array(z.string().check(z.minLength(1)))
  .check(z.refine(ids => new Set(ids).size === ids.length));
const projectOrder = z
  .array(z.string().check(z.regex(/^(project|repo):.+/)))
  .check(z.refine(ids => new Set(ids).size === ids.length));

const entry = <Schema extends z.ZodMiniType>(value: Schema) =>
  z.object({ revision, value });

export const syncedPreferencesSchema = z.object({
  "sidebar.collapsedSections": entry(collapsedSections),
  "sidebar.collapsedProjects": entry(collapsedProjects),
  // Older KV snapshots may lack either manual order.
  "sidebar.pinOrder": z._default(entry(pinOrder), { revision: 0, value: [] }),
  "sidebar.projectOrder": z._default(entry(projectOrder), { revision: 0, value: [] }),
});
export type SyncedPreferences = z.infer<typeof syncedPreferencesSchema>;

const write = <Key extends SyncedKey, Schema extends z.ZodMiniType>(
  key: Key,
  value: Schema,
) =>
  z.object({
    key: z.literal(key),
    value,
    expectedRevision: revision,
  });
export const syncedPreferenceWriteSchema = z.union([
  write("sidebar.collapsedSections", collapsedSections),
  write("sidebar.collapsedProjects", collapsedProjects),
  write("sidebar.projectOrder", projectOrder),
  write("sidebar.pinOrder", pinOrder),
]);
export type SyncedPreferenceWrite = z.infer<typeof syncedPreferenceWriteSchema>;

const stored = <Key extends SyncedKey, Schema extends z.ZodMiniType>(
  key: Key,
  value: Schema,
) => z.object({ key: z.literal(key), revision, value });
export const syncedPreferenceEntrySchema = z.union([
  stored("sidebar.collapsedSections", collapsedSections),
  stored("sidebar.collapsedProjects", collapsedProjects),
  stored("sidebar.projectOrder", projectOrder),
  stored("sidebar.pinOrder", pinOrder),
]);
export type SyncedPreferenceEntry = z.infer<typeof syncedPreferenceEntrySchema>;
