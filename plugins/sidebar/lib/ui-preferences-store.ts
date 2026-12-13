import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { uiPreferencesContract } from "./ui-preferences-contract";
import {
  UI_PREFERENCES_CHANNEL,
  syncedPreferenceEntrySchema,
  syncedPreferencesSchema,
  type SyncedPreferences,
} from "./ui-preferences-schema";

const STORE_KEY = "ui-preferences";

async function legacyPreferences(bb: BbPluginApi): Promise<Record<string, unknown>> {
  try {
    return (await bb.sdk.system?.uiPreferences?.list?.())?.preferences ?? {};
  } catch (error) {
    // Older SDKs can expose the method even when the host lacks the route.
    if (error instanceof Error && "status" in error &&
        (error.status === 404 || error.status === 405 || error.status === 501)) return {};
    throw error;
  }
}

export function registerUiPreferences(bb: BbPluginApi) {
  // Initialization and compare-and-swap share a queue across both RPCs.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const read = async (): Promise<SyncedPreferences> => {
    const stored = await bb.storage.kv.get(STORE_KEY);
    if (stored != null) return syncedPreferencesSchema.parse(stored);
    const preferences = await legacyPreferences(bb);
    const initial = syncedPreferencesSchema.parse({
      "sidebar.collapsedSections": preferences["sidebar.collapsedSections"] ?? { revision: 0, value: [] },
      "sidebar.collapsedProjects": preferences["sidebar.collapsedProjects"] ?? { revision: 0, value: [] },
    });
    await bb.storage.kv.set(STORE_KEY, initial);
    return initial;
  };
  bb.rpc.register(uiPreferencesContract, {
    "uiPreferences.read": () => serialize(read),
    "uiPreferences.write": (input) => serialize(async () => {
      const current = await read();
      const { key, expectedRevision, value } = input;
      if (current[key].revision !== expectedRevision) throw new Error("Revision conflict");
      const revision = expectedRevision + 1;
      await bb.storage.kv.set(STORE_KEY, { ...current, [key]: { revision, value } });
      const entry = syncedPreferenceEntrySchema.parse({ key, revision, value });
      bb.realtime.publish(UI_PREFERENCES_CHANNEL, entry);
      return entry;
    }),
  });
}
