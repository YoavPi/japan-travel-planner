import { renderHook, waitFor } from "@testing-library/react";
import { usePlacePhoto, useCachedPlacePhotos, photoKey } from "./usePlacePhotos";
import { getDetails, isPlacesEnabled } from "../services/googlePlaces";
import { lookupPlacePhotos, persistPlacePhoto } from "../services/placePhotoCache";

/* Covers the actual incident (Phase A of the photo cost-model fix): a bulk
   list render must NEVER issue a billed Place Details call, no matter how
   many items it's handed — that's how a 137-point trip burned ~$4.66 of the
   shared budget on thumbnails nobody clicked. Only a single, on-demand
   lookup (usePlacePhoto) may bill, and even then at most once per distinct
   key per page session. */
jest.mock("../services/googlePlaces", () => ({
  __esModule: true,
  getDetails: jest.fn(),
  isPlacesEnabled: jest.fn(),
}));

/* Phase B — the durable shared cache. Defaults to "always a miss, persist
   is a no-op" so the existing Phase A tests exercise the billed ladder
   exactly as before; individual tests below override these to cover a
   cache HIT and the persist-on-resolve behavior. */
jest.mock("../services/placePhotoCache", () => ({
  __esModule: true,
  lookupPlacePhotos: jest.fn(),
  persistPlacePhoto: jest.fn(),
}));

/* CRA's Jest preset sets resetMocks:true, so mock implementations are wiped
   between tests — re-wire them here (see googleSavedPlaces.test.js). */
beforeEach(() => {
  getDetails.mockImplementation(async (id) => ({ photoUrl: `https://lh3.googleusercontent.com/photo-for-${id}` }));
  isPlacesEnabled.mockImplementation(() => true);
  lookupPlacePhotos.mockResolvedValue({});
  persistPlacePhoto.mockResolvedValue(null);
});

describe("useCachedPlacePhotos — bulk list rendering is 100% free", () => {
  test("never calls getDetails, even for a large array of items with place_ids", async () => {
    const items = Array.from({ length: 150 }, (_, i) => ({
      place_id: `bulk-${i}`,
      name: `מקום ${i}`,
    }));
    renderHook(() => useCachedPlacePhotos(items));
    // Give any stray microtask a chance to run before asserting the negative.
    await new Promise((r) => setTimeout(r, 0));
    expect(getDetails).not.toHaveBeenCalled();
  });

  test("still resolves the free photoName path for items that carry one", async () => {
    const items = [{ place_id: "x1", photoName: "places/x1/photos/abc" }];
    const { result } = renderHook(() => useCachedPlacePhotos(items));
    await waitFor(() => {
      expect(result.current[photoKey(items[0])]).toBeTruthy();
    });
    expect(getDetails).not.toHaveBeenCalled();
  });
});

describe("usePlacePhoto — single item, on-demand, cached per session", () => {
  test("getDetails is called at most once per distinct key, even across remounts", async () => {
    const item = { place_id: "abc123", name: "כינקאקוג'י" };

    const { rerender, unmount } = renderHook(({ it }) => usePlacePhoto(it), {
      initialProps: { it: item },
    });
    await waitFor(() => expect(getDetails).toHaveBeenCalledTimes(1));
    expect(getDetails).toHaveBeenCalledWith("abc123", { purpose: "photo" });

    // Re-render with a new object of the SAME key — must not re-fetch.
    rerender({ it: { ...item } });
    unmount();

    // Remount fresh with the same key — the module-level CACHE still dedupes.
    const view = renderHook(() => usePlacePhoto({ place_id: "abc123", name: "כינקאקוג'י" }));
    await waitFor(() => expect(view.result.current).toBeTruthy());

    expect(getDetails).toHaveBeenCalledTimes(1);
  });

  test("a DIFFERENT place_id resolves independently (its own cache entry)", async () => {
    renderHook(() => usePlacePhoto({ place_id: "distinct-1", name: "א" }));
    await waitFor(() => expect(getDetails).toHaveBeenCalledWith("distinct-1", { purpose: "photo" }));
    expect(getDetails).toHaveBeenCalledTimes(1);
  });

  test("dev-mode warns when handed an array instead of a single item", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    renderHook(() => usePlacePhoto([{ place_id: "should-not-happen" }]));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("usePlacePhoto — Phase B durable shared cache", () => {
  test("a cache HIT is used directly and getDetails is NOT called", async () => {
    const item = { place_id: "durable-hit-1", name: "מקום עם תמונה שמורה" };
    const key = photoKey(item);
    lookupPlacePhotos.mockImplementation(async (keys) =>
      keys.includes(key) ? { [key]: "https://x.supabase.co/storage/v1/object/public/place-photos/durable-hit-1.jpg" } : {},
    );

    const { result } = renderHook(() => usePlacePhoto(item));
    await waitFor(() => expect(result.current).toBe("https://x.supabase.co/storage/v1/object/public/place-photos/durable-hit-1.jpg"));

    expect(getDetails).not.toHaveBeenCalled();
    expect(persistPlacePhoto).not.toHaveBeenCalled();
  });

  test("a cache MISS falls through to the billed ladder and persists the resolved photo", async () => {
    const item = { place_id: "durable-miss-1", name: "מקום חדש", coordinates: { lat: 35.0116, lng: 135.7681 } };
    const key = photoKey(item);
    lookupPlacePhotos.mockResolvedValue({}); // miss for every key

    const { result } = renderHook(() => usePlacePhoto(item));
    await waitFor(() => expect(getDetails).toHaveBeenCalledWith("durable-miss-1", { purpose: "photo" }));
    await waitFor(() => expect(result.current).toBe("https://lh3.googleusercontent.com/photo-for-durable-miss-1"));

    await waitFor(() => expect(persistPlacePhoto).toHaveBeenCalledWith({
      key,
      sourceUrl: "https://lh3.googleusercontent.com/photo-for-durable-miss-1",
      placeId: "durable-miss-1",
      lat: 35.0116,
      lng: 135.7681,
    }));
  });
});

describe("useCachedPlacePhotos — Phase B durable shared cache", () => {
  test("resolves an item with no free path via the durable cache lookup, without billing", async () => {
    const items = [{ place_id: "bulk-durable-1", name: "מקום בבנק", coordinates: { lat: 1, lng: 2 } }];
    const key = photoKey(items[0]);
    lookupPlacePhotos.mockResolvedValue({ [key]: "https://x.supabase.co/storage/v1/object/public/place-photos/bulk-durable-1.jpg" });

    const { result } = renderHook(() => useCachedPlacePhotos(items));
    await waitFor(() => expect(result.current[key]).toBe("https://x.supabase.co/storage/v1/object/public/place-photos/bulk-durable-1.jpg"));
    expect(getDetails).not.toHaveBeenCalled();
  });
});
