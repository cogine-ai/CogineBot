import {
  normalizeToolActivityPreference,
  TOOL_ACTIVITY_STORAGE_KEY,
  toolActivityEnabled,
} from "@rakazo/core";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

let enabled: boolean | undefined;
let pending = Promise.resolve();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: boolean) {
  enabled = next;
  for (const listener of listeners) listener();
}

export function useToolActivity() {
  return useSyncExternalStore(
    subscribe,
    () => enabled ?? false,
    () => false,
  );
}

export async function loadToolActivityPreference() {
  const raw = await SecureStore.getItemAsync(TOOL_ACTIVITY_STORAGE_KEY).catch(() => null);
  // A late startup read must never undo a choice made in Account.
  if (enabled === undefined) publish(toolActivityEnabled(normalizeToolActivityPreference(raw)));
}

export function setToolActivityEnabled(next: boolean) {
  publish(next);
  // Serialize rapid switches without delaying the visible preference.
  pending = pending
    .then(() => SecureStore.setItemAsync(TOOL_ACTIVITY_STORAGE_KEY, next ? "on" : "off"))
    .catch(() => {
      // Keep the in-memory choice if storage is unavailable.
    });
  return pending;
}
