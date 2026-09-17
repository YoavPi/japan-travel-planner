/* CRA's Jest preset sets resetMocks:true, so mock implementations are wiped
   between tests — each describe block re-wires what it needs (see
   attachmentService.test.js / googleSavedPlaces.test.js for the pattern). */
jest.mock("../lib/supabase", () => ({
  __esModule: true,
  isSupabaseEnabled: jest.fn(() => false),
  supabase: { from: jest.fn(), auth: { getSession: jest.fn() } },
}));

import { supabase, isSupabaseEnabled } from "../lib/supabase";
import { lookupPlacePhotos, persistPlacePhoto, PLACE_PHOTO_TTL_DAYS } from "./placePhotoCache";

describe("lookupPlacePhotos: Supabase disabled (keyless public demo)", () => {
  test("resolves {} with no throw, no network call", async () => {
    await expect(lookupPlacePhotos(["pid:abc"])).resolves.toEqual({});
    expect(supabase.from).not.toHaveBeenCalled();
  });

  test("an empty/undefined key list resolves {} without even checking Supabase", async () => {
    await expect(lookupPlacePhotos([])).resolves.toEqual({});
    await expect(lookupPlacePhotos(undefined)).resolves.toEqual({});
  });
});

describe("lookupPlacePhotos: Supabase enabled", () => {
  beforeEach(() => {
    isSupabaseEnabled.mockReturnValue(true);
  });

  test("returns a { key: url } map for fresh rows", async () => {
    const url = "https://x.supabase.co/storage/v1/object/public/place-photos/pid_abc.jpg";
    const inMock = jest.fn().mockResolvedValue({
      data: [{ key: "pid:abc", url, refreshed_at: new Date().toISOString() }],
      error: null,
    });
    const selectMock = jest.fn(() => ({ in: inMock }));
    supabase.from.mockReturnValue({ select: selectMock });

    const out = await lookupPlacePhotos(["pid:abc"]);
    expect(out).toEqual({ "pid:abc": url });
    expect(supabase.from).toHaveBeenCalledWith("place_photos");
    expect(selectMock).toHaveBeenCalledWith("key,url,refreshed_at");
    expect(inMock).toHaveBeenCalledWith("key", ["pid:abc"]);
  });

  test("filters out a row older than the TTL (treated as a miss)", async () => {
    const staleDate = new Date(Date.now() - (PLACE_PHOTO_TTL_DAYS + 1) * 24 * 60 * 60 * 1000).toISOString();
    const freshDate = new Date().toISOString();
    const inMock = jest.fn().mockResolvedValue({
      data: [
        { key: "pid:stale", url: "https://x.supabase.co/storage/v1/object/public/place-photos/stale.jpg", refreshed_at: staleDate },
        { key: "pid:fresh", url: "https://x.supabase.co/storage/v1/object/public/place-photos/fresh.jpg", refreshed_at: freshDate },
      ],
      error: null,
    });
    supabase.from.mockReturnValue({ select: jest.fn(() => ({ in: inMock })) });

    const out = await lookupPlacePhotos(["pid:stale", "pid:fresh"]);
    expect(out).toEqual({ "pid:fresh": "https://x.supabase.co/storage/v1/object/public/place-photos/fresh.jpg" });
  });

  test("a Supabase error resolves {} rather than throwing", async () => {
    supabase.from.mockReturnValue({
      select: jest.fn(() => ({ in: jest.fn().mockResolvedValue({ data: null, error: new Error("table does not exist") }) })),
    });
    await expect(lookupPlacePhotos(["pid:abc"])).resolves.toEqual({});
  });

  test("a thrown/rejected query resolves {} rather than rejecting", async () => {
    supabase.from.mockReturnValue({
      select: jest.fn(() => ({ in: jest.fn().mockRejectedValue(new Error("network down")) })),
    });
    await expect(lookupPlacePhotos(["pid:abc"])).resolves.toEqual({});
  });

  test("chunks lookups at 100 keys per call", async () => {
    const inMock = jest.fn().mockResolvedValue({ data: [], error: null });
    supabase.from.mockReturnValue({ select: jest.fn(() => ({ in: inMock })) });
    const keys = Array.from({ length: 137 }, (_, i) => `pid:${i}`);
    await lookupPlacePhotos(keys);
    expect(inMock).toHaveBeenCalledTimes(2); // 100 + 37
  });
});

describe("persistPlacePhoto: Supabase disabled", () => {
  test("resolves null with no throw, no fetch", async () => {
    const fetchSpy = jest.spyOn(global, "fetch");
    await expect(persistPlacePhoto({ key: "pid:abc", sourceUrl: "https://maps.googleapis.com/maps/api/streetview?x=1" }))
      .resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("persistPlacePhoto: Supabase enabled", () => {
  beforeEach(() => {
    isSupabaseEnabled.mockReturnValue(true);
    supabase.auth.getSession.mockResolvedValue({ data: { session: { access_token: "tok123" } } });
  });

  test("returns null (no fetch) when there is no session token", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: null } });
    const fetchSpy = jest.spyOn(global, "fetch");
    await expect(persistPlacePhoto({ key: "pid:abc", sourceUrl: "https://maps.googleapis.com/maps/api/streetview?x=1" }))
      .resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  test("posts to /api/cache-place-photo with the bearer token and returns the resulting url", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ url: "https://x.supabase.co/storage/v1/object/public/place-photos/pid_abc.jpg" }),
    });
    const url = await persistPlacePhoto({ key: "pid:abc", sourceUrl: "https://maps.googleapis.com/maps/api/streetview?x=1", placeId: "abc", lat: 35, lng: 135 });
    expect(url).toBe("https://x.supabase.co/storage/v1/object/public/place-photos/pid_abc.jpg");
    expect(global.fetch).toHaveBeenCalledWith("/api/cache-place-photo", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ authorization: "Bearer tok123" }),
    }));
    global.fetch.mockRestore();
  });

  test("a non-ok response resolves null rather than throwing", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue({ ok: false, json: async () => ({ error: "rate-limited-user" }) });
    await expect(persistPlacePhoto({ key: "pid:abc", sourceUrl: "https://maps.googleapis.com/maps/api/streetview?x=1" }))
      .resolves.toBeNull();
    global.fetch.mockRestore();
  });

  test("a network throw resolves null rather than rejecting", async () => {
    jest.spyOn(global, "fetch").mockRejectedValue(new Error("network down"));
    await expect(persistPlacePhoto({ key: "pid:abc", sourceUrl: "https://maps.googleapis.com/maps/api/streetview?x=1" }))
      .resolves.toBeNull();
    global.fetch.mockRestore();
  });
});
