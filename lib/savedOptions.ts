import type { RestaurantItem } from "@/types/restaurant";

const MANUAL_STORAGE_KEY = "food-wheel-manual-options";
const GOOGLE_STORAGE_KEY = "food-wheel-google-options";
// Opening status goes stale, so Google results only survive for a short time in the same tab.
const GOOGLE_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export type SavedOptions = {
  manualNames: string[];
  googleItems: RestaurantItem[];
  googleFetchedAt: number | null;
};

function readJson(getStorage: () => Storage, key: string): unknown {
  try {
    const value = getStorage().getItem(key);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function writeJson(getStorage: () => Storage, key: string, value: unknown) {
  try {
    if (value === null) {
      getStorage().removeItem(key);
    } else {
      getStorage().setItem(key, JSON.stringify(value));
    }
  } catch {
    // Storage can be full or blocked; the wheel still works without saving.
  }
}

function isGoogleItem(value: unknown): value is RestaurantItem {
  if (!value || typeof value !== "object") {
    return false;
  }

  const item = value as Partial<RestaurantItem>;

  return (
    item.source === "google_places" &&
    item.verified === true &&
    typeof item.id === "string" &&
    typeof item.name === "string" &&
    typeof item.placeId === "string"
  );
}

export function loadSavedOptions(): SavedOptions {
  const manual = readJson(() => window.localStorage, MANUAL_STORAGE_KEY);
  const manualNames = Array.isArray(manual)
    ? manual.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  const google = readJson(() => window.sessionStorage, GOOGLE_STORAGE_KEY) as {
    fetchedAt?: unknown;
    items?: unknown;
  } | null;

  if (
    !google ||
    typeof google.fetchedAt !== "number" ||
    Date.now() - google.fetchedAt > GOOGLE_MAX_AGE_MS ||
    !Array.isArray(google.items)
  ) {
    return { manualNames, googleItems: [], googleFetchedAt: null };
  }

  return {
    manualNames,
    googleItems: google.items.filter(isGoogleItem),
    googleFetchedAt: google.fetchedAt,
  };
}

export function saveOptions(items: RestaurantItem[], googleFetchedAt: number | null) {
  const manualNames = items.filter((item) => item.source === "manual").map((item) => item.name);
  const googleItems = items.filter((item) => item.source === "google_places");

  writeJson(() => window.localStorage, MANUAL_STORAGE_KEY, manualNames.length > 0 ? manualNames : null);
  writeJson(
    () => window.sessionStorage,
    GOOGLE_STORAGE_KEY,
    googleItems.length > 0 && googleFetchedAt !== null
      ? { fetchedAt: googleFetchedAt, items: googleItems }
      : null,
  );
}
