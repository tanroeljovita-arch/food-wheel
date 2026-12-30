import { buildFoodSearchQueries } from "@/lib/foodSearchQueries";
import { normalizePlace } from "@/lib/normalizePlace";
import type { PlacesSearchInput } from "@/lib/validation";
import type { RestaurantItem } from "@/types/restaurant";

const GOOGLE_PLACES_TEXT_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const PLACE_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.rating",
  // Price fields can affect Google Places billing; they are requested only for filtering/display.
  "places.priceRange",
  "places.priceLevel",
  "places.location",
  "places.primaryType",
  "places.types",
  "places.photos",
  "places.googleMapsUri",
  // Opening-hours fields can affect Google Places billing; they are requested only for filtering.
  "places.currentOpeningHours",
  "places.regularOpeningHours",
].join(",");
const TEXT_SEARCH_FIELD_MASK = `${PLACE_FIELD_MASK},nextPageToken`;
const TEXT_SEARCH_PAGE_SIZE = 20;
const TEXT_SEARCH_MAX_PAGES = 3;
const EARTH_RADIUS_METERS = 6371000;
const EMPTY_KEYWORD_QUERIES = ["restaurant", "food", "meal takeaway", "cafe", "local food"];

function debugLog(...args: unknown[]) {
  if (process.env.NODE_ENV === "development") {
    console.log(...args);
  }
}

type GooglePlacesResponse = {
  places?: unknown[];
  nextPageToken?: string;
  error?: {
    message?: string;
    status?: string;
  };
};

type OpeningPeriodPoint = {
  day?: number;
  hour?: number;
  minute?: number;
};

type OpeningPeriod = {
  open?: OpeningPeriodPoint;
  close?: OpeningPeriodPoint;
};

type GooglePlaceWithHours = Parameters<typeof normalizePlace>[0] & {
  currentOpeningHours?: {
    openNow?: boolean;
    periods?: OpeningPeriod[];
  };
  regularOpeningHours?: {
    periods?: OpeningPeriod[];
  };
};

type NormalizedPlaceWithRaw = {
  item: RestaurantItem;
  raw: GooglePlaceWithHours;
};

async function fetchGooglePlacesPage(
  url: string,
  apiKey: string,
  fieldMask: string,
  body: Record<string, unknown>,
) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": fieldMask,
      },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as GooglePlacesResponse;

    if (!response.ok) {
      throw new Error(data.error?.message || "Google Places returned an error.");
    }

    return data;
  } catch (error) {
    if (error instanceof Error && error.message !== "fetch failed") {
      throw error;
    }

    throw new Error(
      "Could not reach Google Places search. Check your internet connection, API key, and enabled Google Places APIs.",
    );
  }
}

function getDistanceMeters(fromLat: number, fromLng: number, toLat: number, toLng: number) {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const lat1 = toRadians(fromLat);
  const lat2 = toRadians(toLat);
  const deltaLat = toRadians(toLat - fromLat);
  const deltaLng = toRadians(toLng - fromLng);
  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) * Math.sin(deltaLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_METERS * c;
}

function getMinutesForWeek(day: number, time: string) {
  const [hours, minutes] = time.split(":").map(Number);

  return day * 1440 + hours * 60 + minutes;
}

function isOpenAtTargetTime(periods: OpeningPeriod[] | undefined, targetDay: number, targetTime: string) {
  if (!periods || periods.length === 0) {
    return undefined;
  }

  const targetMinutes = getMinutesForWeek(targetDay, targetTime);
  const targetCandidates = [targetMinutes, targetMinutes + 7 * 1440];

  for (const period of periods) {
    // Google returns an opening time without a closing time for places that are always open.
    if (period.open && !period.close) {
      return true;
    }

    if (
      typeof period.open?.day !== "number" ||
      typeof period.open?.hour !== "number" ||
      typeof period.open?.minute !== "number" ||
      typeof period.close?.day !== "number" ||
      typeof period.close?.hour !== "number" ||
      typeof period.close?.minute !== "number"
    ) {
      continue;
    }

    let openMinutes = period.open.day * 1440 + period.open.hour * 60 + period.open.minute;
    let closeMinutes = period.close.day * 1440 + period.close.hour * 60 + period.close.minute;

    if (closeMinutes <= openMinutes) {
      closeMinutes += 7 * 1440;
    }

    if (targetCandidates.some((candidate) => candidate >= openMinutes && candidate < closeMinutes)) {
      return true;
    }
  }

  return false;
}

function getOpeningStatus(place: GooglePlaceWithHours, input: PlacesSearchInput) {
  if (input.openingMode === "open_now") {
    if (place.currentOpeningHours?.openNow === true) {
      return "open_now" as const;
    }

    if (place.currentOpeningHours?.openNow === false) {
      return "closed_now" as const;
    }

    return "unknown" as const;
  }

  if (!input.targetTime) {
    return "unknown" as const;
  }

  const periods = place.currentOpeningHours?.periods || place.regularOpeningHours?.periods;
  const openAtSelectedTime = isOpenAtTargetTime(periods, input.targetDay, input.targetTime);

  if (openAtSelectedTime === true) {
    return "open_at_selected_time" as const;
  }

  if (openAtSelectedTime === false) {
    return "closed_at_selected_time" as const;
  }

  return "unknown" as const;
}

function getSelectedPriceLevels(input: PlacesSearchInput) {
  if (input.priceFilter === "budget") {
    return new Set(["PRICE_LEVEL_INEXPENSIVE"]);
  }

  if (input.priceFilter === "moderate") {
    return new Set(["PRICE_LEVEL_MODERATE"]);
  }

  if (input.priceFilter === "higher") {
    return new Set(["PRICE_LEVEL_EXPENSIVE"]);
  }

  if (input.priceFilter === "premium") {
    return new Set(["PRICE_LEVEL_VERY_EXPENSIVE"]);
  }

  return null;
}

function matchesSelectedPrice(item: RestaurantItem, input: PlacesSearchInput) {
  if (input.priceLevel) {
    return item.priceLevel === input.priceLevel;
  }

  const selectedPriceLevels = getSelectedPriceLevels(input);

  if (!selectedPriceLevels) {
    return true;
  }

  return typeof item.priceLevel === "string" && selectedPriceLevels.has(item.priceLevel);
}

function getPriceSortRank(item: RestaurantItem, input: PlacesSearchInput) {
  if (!input.priceFilter && !input.priceLevel) {
    return 0;
  }

  return matchesSelectedPrice(item, input) ? 0 : 1;
}

export async function searchGooglePlaces(input: PlacesSearchInput): Promise<RestaurantItem[]> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;

  if (!apiKey) {
    throw new Error("Google Places API key is missing. Add GOOGLE_MAPS_API_KEY to .env.local.");
  }

  const locationCircle = {
    center: {
      latitude: input.lat,
      longitude: input.lng,
    },
    radius: input.radius,
  };

  const places: unknown[] = [];
  const trimmedKeyword = input.keyword.trim();
  const searchQueries = trimmedKeyword ? buildFoodSearchQueries(trimmedKeyword) : EMPTY_KEYWORD_QUERIES;

  for (const query of searchQueries) {
    const baseBody = {
      textQuery: query,
      locationBias: {
        circle: locationCircle,
      },
      pageSize: TEXT_SEARCH_PAGE_SIZE,
    };
    let pageToken: string | undefined;

    for (let page = 0; page < TEXT_SEARCH_MAX_PAGES; page += 1) {
      const data = await fetchGooglePlacesPage(
        GOOGLE_PLACES_TEXT_SEARCH_URL,
        apiKey,
        TEXT_SEARCH_FIELD_MASK,
        pageToken ? { ...baseBody, pageToken } : baseBody,
      );

      if (Array.isArray(data.places)) {
        places.push(...data.places);
      }

      if (!data.nextPageToken) {
        break;
      }

      pageToken = data.nextPageToken;
    }
  }

  const dedupedValidPlaces = new Map<string, NormalizedPlaceWithRaw>();
  const placeMatchCounts = new Map<string, number>();
  const insideRadiusPlaces = new Map<string, RestaurantItem>();
  let insideRadiusCount = 0;
  let afterOpeningHoursCount = 0;
  let hiddenByOpeningHoursCount = 0;
  let afterPriceFilterCount = 0;
  let hiddenByPriceCount = 0;

  for (const place of places) {
    const googlePlace = place as GooglePlaceWithHours;
    const normalizedPlace = normalizePlace(googlePlace);

    if (
      !normalizedPlace?.placeId ||
      typeof normalizedPlace.lat !== "number" ||
      typeof normalizedPlace.lng !== "number"
    ) {
      continue;
    }

    placeMatchCounts.set(
      normalizedPlace.placeId,
      (placeMatchCounts.get(normalizedPlace.placeId) || 0) + 1,
    );

    if (!dedupedValidPlaces.has(normalizedPlace.placeId)) {
      dedupedValidPlaces.set(normalizedPlace.placeId, {
        item: normalizedPlace,
        raw: googlePlace,
      });
    }
  }

  for (const { item: normalizedPlace, raw } of dedupedValidPlaces.values()) {
    if (
      typeof normalizedPlace.lat !== "number" ||
      typeof normalizedPlace.lng !== "number" ||
      !normalizedPlace.placeId
    ) {
      continue;
    }

    const distanceMeters = getDistanceMeters(
      input.lat,
      input.lng,
      normalizedPlace.lat,
      normalizedPlace.lng,
    );

    if (distanceMeters > input.radius) {
      continue;
    }

    insideRadiusCount += 1;

    const openingStatus = getOpeningStatus(raw, input);

    if (openingStatus !== "open_now" && openingStatus !== "open_at_selected_time") {
      hiddenByOpeningHoursCount += 1;
      continue;
    }

    afterOpeningHoursCount += 1;

    if (input.priceFilter || input.priceLevel) {
      if (!matchesSelectedPrice(normalizedPlace, input)) {
        hiddenByPriceCount += 1;
        continue;
      }
    }

    insideRadiusPlaces.set(normalizedPlace.placeId, {
      ...normalizedPlace,
      distanceMeters,
      openingStatus,
    });
    afterPriceFilterCount += 1;
  }

  debugLog("Google Places original food keyword", input.keyword);
  debugLog("Google Places generated query variants", searchQueries);
  debugLog("Google Places raw results fetched", places.length);
  debugLog("Google Places query count", searchQueries.length);
  debugLog("Google Places deduped count", dedupedValidPlaces.size);
  debugLog("Google Places inside-radius count", insideRadiusCount);
  debugLog("Google Places after opening-hours filter count", afterOpeningHoursCount);
  debugLog("Google Places after price filter count", afterPriceFilterCount);
  debugLog("Google Places final displayed count", insideRadiusPlaces.size);
  debugLog("Google Places hidden by opening-hours filter", hiddenByOpeningHoursCount);
  debugLog("Google Places hidden by price filter", hiddenByPriceCount);
  debugLog("Google Places selected radius meters", input.radius);

  return Array.from(insideRadiusPlaces.values()).sort(
    (first, second) =>
      getPriceSortRank(first, input) - getPriceSortRank(second, input) ||
      (placeMatchCounts.get(second.placeId || "") || 0) -
        (placeMatchCounts.get(first.placeId || "") || 0),
  );
}
