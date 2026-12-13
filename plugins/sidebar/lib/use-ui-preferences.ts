import { useCallback, useEffect, useRef } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { uiPreferencesContract } from "./ui-preferences-contract";
import {
  UI_PREFERENCES_CHANNEL,
  syncedPreferenceEntrySchema,
  type SyncedKey,
  type SyncedPreferenceWrite,
  type SyncedPreferences,
} from "./ui-preferences-schema";
import {
  updateState,
  useClientState,
  type ClientState,
} from "./client-state";

// Grouping, date sort, hidden statuses and archive visibility stay local.
interface Mirror {
  pinnedCollapsed: boolean;
  collapsedProjects: string[];
  projectOrder: string[];
  pinOrder: string[];
}

// Only standalone repositories have a matching BB project. Drive groups
// collapse locally, even when their ids coincide with a repository id.
const REPO_PREFIX = "repo:";

function projectionOf(state: ClientState): Mirror {
  return {
    projectOrder: state.projectOrder,
    pinOrder: state.pinOrder,
    pinnedCollapsed: state.collapsed.includes("pinned"),
    collapsedProjects: state.collapsed
      .filter((key) => key.startsWith(REPO_PREFIX))
      .map((key) => key.slice(REPO_PREFIX.length))
      .sort(),
  };
}

function mirrorOf(host: SyncedPreferences): Mirror {
  return {
    projectOrder: host["sidebar.projectOrder"].value,
    pinOrder: host["sidebar.pinOrder"].value,
    pinnedCollapsed: host["sidebar.collapsedSections"].value.includes("pinned"),
    collapsedProjects: [...host["sidebar.collapsedProjects"].value].sort(),
  };
}

function applyMirror(current: ClientState, mirror: Mirror): ClientState {
  const collapsed = current.collapsed.filter(
    (key) => key !== "pinned" && !key.startsWith(REPO_PREFIX),
  );
  if (mirror.pinnedCollapsed) collapsed.push("pinned");
  for (const id of mirror.collapsedProjects)
    collapsed.push(`${REPO_PREFIX}${id}`);
  return { ...current, collapsed, projectOrder: mirror.projectOrder, pinOrder: mirror.pinOrder };
}

// One local change becomes one BB write, computed against the latest known
// host value so entries the plugin does not show (other projects, the
// Threads section) survive.
function writeFor(
  key: SyncedKey,
  host: SyncedPreferences,
  previous: Mirror,
  next: Mirror,
): SyncedPreferenceWrite {
  const expectedRevision = host[key].revision;
  switch (key) {
    case "sidebar.projectOrder":
      return { key, expectedRevision, value: next.projectOrder };
    case "sidebar.pinOrder":
      return { key, expectedRevision, value: next.pinOrder };
    case "sidebar.collapsedSections": {
      const rest = host[key].value.filter((id) => id !== "pinned");
      return {
        key,
        expectedRevision,
        value: next.pinnedCollapsed ? [...rest, "pinned"] : rest,
      };
    }
    case "sidebar.collapsedProjects": {
      const before = new Set(previous.collapsedProjects);
      const after = new Set(next.collapsedProjects);
      const removed = new Set([...before].filter((id) => !after.has(id)));
      const added = [...after].filter((id) => !before.has(id));
      const kept = host[key].value.filter((id) => !removed.has(id));
      return {
        key,
        expectedRevision,
        value: [...kept, ...added.filter((id) => !kept.includes(id))],
      };
    }
  }
}

function changedKeys(previous: Mirror, next: Mirror): SyncedKey[] {
  const keys: SyncedKey[] = [];
  if (previous.pinnedCollapsed !== next.pinnedCollapsed)
    keys.push("sidebar.collapsedSections");
  if (previous.collapsedProjects.join() !== next.collapsedProjects.join())
    keys.push("sidebar.collapsedProjects");
  if (JSON.stringify(previous.projectOrder) !== JSON.stringify(next.projectOrder))
    keys.push("sidebar.projectOrder");
  if (JSON.stringify(previous.pinOrder) !== JSON.stringify(next.pinOrder))
    keys.push("sidebar.pinOrder");
  return keys;
}

const newer = <E extends { revision: number }>(a: E, b: E): E =>
  a.revision > b.revision ? a : b;

// Snapshots can arrive out of order (a slow read answering after a realtime
// update), so merge per key and never roll a key back to an older revision.
function mergeSnapshot(
  current: SyncedPreferences | null,
  next: SyncedPreferences,
): SyncedPreferences {
  if (!current) return next;
  return {
    "sidebar.pinOrder": newer(current["sidebar.pinOrder"], next["sidebar.pinOrder"]),
    "sidebar.projectOrder": newer(
      current["sidebar.projectOrder"],
      next["sidebar.projectOrder"],
    ),
    "sidebar.collapsedSections": newer(
      current["sidebar.collapsedSections"],
      next["sidebar.collapsedSections"],
    ),
    "sidebar.collapsedProjects": newer(
      current["sidebar.collapsedProjects"],
      next["sidebar.collapsedProjects"],
    ),
  };
}

// The mirror only advances once the host acknowledges a value; pending keys
// keep their local value on top of any host snapshot until then.
function advanceMirror(ack: Mirror, key: SyncedKey, next: Mirror): Mirror {
  switch (key) {
    case "sidebar.projectOrder":
      return { ...ack, projectOrder: next.projectOrder };
    case "sidebar.pinOrder":
      return { ...ack, pinOrder: next.pinOrder };
    case "sidebar.collapsedSections":
      return { ...ack, pinnedCollapsed: next.pinnedCollapsed };
    case "sidebar.collapsedProjects":
      return { ...ack, collapsedProjects: next.collapsedProjects };
  }
}

function pendingMirror(ack: Mirror, pending: Map<SyncedKey, Mirror>): Mirror {
  let target = ack;
  for (const [key, next] of pending) target = advanceMirror(target, key, next);
  return target;
}

/**
 * Mirrors manual orders and collapse state in the plugin KV. The server is the
 * source of truth once read; localStorage stays the cache and the fallback
 * while the server is unreachable. Read on mount, reconnect and focus
 * to catch up on any missed realtime entries.
 */
export function useUiPreferences(onError: (error: unknown) => void) {
  const rpc = useRpc<typeof uiPreferencesContract>();
  const connection = useRealtimeConnectionState();
  const state = useClientState();
  const initial = useRef(state);
  const host = useRef<SyncedPreferences | null>(null);
  // The plugin-side values the host last agreed with. A local change is a
  // difference from this; it only advances once a write is acknowledged.
  const mirror = useRef<Mirror | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  // Writes run one at a time so revisions chain correctly. Local values
  // whose write has not been acknowledged stay pending and are retried on
  // the next host snapshot instead of being silently dropped.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<SyncedKey, Mirror>());

  // Compare with the last queued value, including any in-flight write.
  // Otherwise its realtime echo can undo a newer drag before the RPC returns.
  const syncPending = useCallback(() => {
    if (!mirror.current) return;
    const next = projectionOf(stateRef.current);
    const queued = pendingMirror(mirror.current, pending.current);
    for (const key of changedKeys(queued, next)) pending.current.set(key, next);
  }, []);

  const flushPending = useCallback((): void => {
    if (!host.current || !mirror.current) return;
    for (const [key, next] of pending.current) {
      queue.current = queue.current.then(async () => {
        // The entry may have been superseded or already acknowledged.
        if (pending.current.get(key) !== next) return;
        const attempt = async (retry: boolean): Promise<void> => {
          if (!host.current || !mirror.current) return;
          try {
            const entry = await rpc.call(
              "uiPreferences.write",
              writeFor(key, host.current, mirror.current, next),
            );
            // A newer local change may already be queued for this key;
            // only clear the entry this request actually wrote.
            if (pending.current.get(key) === next)
              pending.current.delete(key);
            if (entry.revision >= host.current[entry.key].revision) {
              host.current = {
                ...host.current,
                [entry.key]: { revision: entry.revision, value: entry.value },
              };
              mirror.current = advanceMirror(mirror.current, key, next);
              // Advancing the mirror can reveal newer local values still
              // waiting for their own write.
              syncPending();
              flushPending();
            } else {
              // Realtime already delivered a newer revision while this
              // acknowledgement was in flight: reconcile to the retained
              // snapshot instead of rolling host and UI back.
              const agreed = mirrorOf(host.current);
              mirror.current = agreed;
              updateState((current) =>
                applyMirror(current, pendingMirror(agreed, pending.current)),
              );
            }
          } catch (cause) {
            if (!retry) {
              errorRef.current(cause);
              return;
            }
            // Another client changed this key first: retry once against
            // its revision, keeping the local change on top.
            try {
              host.current = mergeSnapshot(
                host.current,
                await rpc.call("uiPreferences.read", null),
              );
            } catch {
              return;
            }
            await attempt(false);
          }
        };
        await attempt(true);
      });
    }
  }, [rpc, syncPending]);

  const apply = useCallback(
    (next: SyncedPreferences) => {
      const merged = mergeSnapshot(host.current, next);
      host.current = merged;
      updateState((current) => {
        // Preserve a drop made while the initial preference read was in flight.
        if (!mirror.current) {
          const local = projectionOf(current);
          for (const key of changedKeys(projectionOf(initial.current), local)) {
            if (key === "sidebar.projectOrder" || key === "sidebar.pinOrder")
              pending.current.set(key, local);
          }
        }
        const agreed = mirrorOf(merged);
        mirror.current = agreed;
        return applyMirror(current, pendingMirror(agreed, pending.current));
      });
      flushPending();
    },
    [flushPending],
  );
  const read = useCallback(
    () =>
      rpc
        .call("uiPreferences.read", null)
        .then(apply)
        .catch(() => {
          // Offline or an older BB: local preferences keep working.
        }),
    [rpc, apply],
  );
  useEffect(() => {
    void read();
  }, [read, connection]);
  useEffect(() => {
    const onFocus = () => void read();
    const onVisible = () => {
      if (document.visibilityState === "visible") void read();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [read]);
  useRealtime(UI_PREFERENCES_CHANNEL, (payload) => {
    const parsed = syncedPreferenceEntrySchema.safeParse(payload);
    if (!parsed.success || !host.current) return;
    const entry = parsed.data;
    if (entry.revision <= host.current[entry.key].revision) return;
    apply({
      ...host.current,
      [entry.key]: { revision: entry.revision, value: entry.value },
    });
  });

  const projection = projectionOf(state);
  const projectionKey = JSON.stringify(projection);
  useEffect(() => {
    syncPending();
    flushPending();
    // The projection key captures every field this effect compares.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectionKey, rpc, flushPending, syncPending]);
}
