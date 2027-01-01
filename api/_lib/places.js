/* Google Places lookup with the shared Supabase cache, used by the AI
   endpoints. Every uncached lookup is billed — callers must bound the count. */

const crypto = require("crypto");
const { SUPA_URL, SUPA_ANON, supaFetch } = require("./access");

const PLACES_KEY = process.env.GOOGLE_PLACES_SERVER_KEY || process.env.REACT_APP_GOOGLE_MAPS_API_KEY || "";

/* Place cache freshness — a cached place identity is reused for 6 months, then
   refreshed from Google on the next lookup. */
const CACHE_TTL_MS = Number(process.env.PLACE_CACHE_TTL_MS || 1000 * 60 * 60 * 24 * 183); // ~6 months

/* Run async tasks with bounded concurrency (keeps us well under the
   function's time budget without hammering the Places API). */
const mapWithConcurrency = async (items, limit, fn) => {
  const out = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

/* Shared Places verification cache — the expensive Text Search call is skipped
   when a search query was already resolved (by anyone). Keyed by a hash of the
   normalized query; stores only the neutral place identity (not trip notes). */
const cacheKey = (q) => crypto.createHash("sha1").update(q.trim().toLowerCase()).digest("hex");

/* Returns { place, fresh } or null. `fresh` = updated within CACHE_TTL_MS
   (6 months) → reuse as-is (0 Google calls). Stale rows are refreshed by the
   caller. `updated_at` falls back to a timestamp stored inside the payload for
   rows created before the column existed. */
const cacheGet = async (q, token) => {
  if (!SUPA_URL || !SUPA_ANON) return null;
  try {
    const r = await supaFetch(`/rest/v1/place_cache?q=eq.${cacheKey(q)}&select=payload,updated_at`, { token });
    if (!r.ok) return null;
    const rows = await r.json();
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row || !row.payload) return null;
    const ts = Date.parse(row.updated_at || row.payload.cached_at || "");
    const fresh = Number.isFinite(ts) && (Date.now() - ts) < CACHE_TTL_MS;
    return { place: row.payload, fresh };
  } catch { return null; }
};

const cacheSet = async (q, place, token) => {
  if (!SUPA_URL || !SUPA_ANON) return;
  const now = new Date().toISOString();
  const payload = { ...place, cached_at: now }; // cached_at = fallback freshness marker
  try { await supaFetch("/rest/v1/place_cache", { token, method: "POST", body: { q: cacheKey(q), payload, updated_at: now }, headers: { Prefer: "resolution=merge-duplicates,return=minimal" } }); }
  catch { /* best-effort */ }
};

/* ── the Places verification step ────────────────────────────────────── */

/* Places API (New) — a SINGLE searchText call with a field mask so we only pay
   for (and receive) exactly id, location, displayName & photos. Field masking
   keeps us on the cheaper SKU and returns the photo reference in the SAME call
   (no extra Place-Details round-trip). If the New API isn't enabled on the key,
   we remember that and fall back to the proven legacy Text Search. */
let placesNewDisabled = false;

const placesSearchNew = async (query) => {
  const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": PLACES_KEY,
      "X-Goog-FieldMask": "places.id,places.location,places.displayName,places.photos",
    },
    body: JSON.stringify({ textQuery: query, maxResultCount: 1, languageCode: "he" }),
  });
  if (r.status === 403 || r.status === 404) { placesNewDisabled = true; const e = new Error("places-new-unavailable"); e.fallback = true; throw e; }
  if (!r.ok) throw new Error(`places-new ${r.status}`);
  const j = await r.json();
  const p = j.places && j.places[0];
  if (!p || !p.location || !Number.isFinite(p.location.latitude)) return null;
  return {
    name: (p.displayName && p.displayName.text) || query,
    place_id: p.id,
    address: "",
    lat: p.location.latitude,
    lng: p.location.longitude,
    rating: null,
    // Photo RESOURCE NAME (New API). The client renders it sized (maxWidthPx=400)
    // via usePlacePhotos — no big images, no extra server call.
    photo_name: Array.isArray(p.photos) && p.photos[0] ? p.photos[0].name : null,
  };
};

const placesSearchLegacy = async (query) => {
  const url = "https://maps.googleapis.com/maps/api/place/textsearch/json?query=" + encodeURIComponent(query) + "&key=" + PLACES_KEY;
  const r = await fetch(url);
  const j = await r.json();
  if (j.status !== "OK" || !Array.isArray(j.results) || !j.results.length) return null;
  const p = j.results[0];
  const loc = p.geometry && p.geometry.location;
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return null;
  return {
    name: p.name || query,
    place_id: p.place_id,
    address: p.formatted_address || "",
    lat: loc.lat,
    lng: loc.lng,
    rating: Number.isFinite(p.rating) ? p.rating : null,
    photo_name: null, // legacy: photos hydrate client-side from place_id as before
  };
};

const placesSearch = async (query) => {
  if (!placesNewDisabled) {
    try { return await placesSearchNew(query); }
    catch (e) { if (!e.fallback) throw e; /* New API unavailable → legacy */ }
  }
  return placesSearchLegacy(query);
};

/* Is Google answering at all? An id-only field mask is the free tier, and the
   query is fixed, so this cannot be used to look anything up. */
const placesAvailable = async () => {
  try {
    const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Goog-Api-Key": PLACES_KEY, "X-Goog-FieldMask": "places.id" },
      body: JSON.stringify({ textQuery: "Tokyo Station", maxResultCount: 1 }),
    });
    if (r.ok) return true;
    // New API not enabled on this key → lookups use the legacy endpoint.
    return (r.status === 403 || r.status === 404) && !!(await placesSearchLegacy("Tokyo Station"));
  } catch { return false; }
};

const verifyPlace = async (spot, token, ctx = {}) => {
  /* Query built server-side (name + city + destination). name is the exact
     official English name; city/destination anchor it to the right place. */
  const region = spot.city || ctx.city || ctx.destination || "";
  const query = [String(spot.name || "").trim(), String(region).trim()].filter(Boolean).join(", ");
  if (!query) return null;
  const withSpot = (place) => place && ({
    ...place,
    category: spot.category || place.category || "אטרקציה",
    note: spot.note || "", // trip-specific — never cached
    crowd: /^(high|medium)$/i.test(spot.crowd || "") ? spot.crowd.toLowerCase() : null,
  });

  // 1️⃣ Cache lookup. FRESH hit (<6 months) → 0 Google calls.
  const cached = await cacheGet(query, token);
  if (cached && cached.fresh && cached.place && cached.place.place_id) return withSpot(cached.place);

  // 2️⃣ Miss OR stale (>6 months) → query Google, upsert (refresh), return.
  try {
    const place = await placesSearch(query);
    if (!place || !place.place_id) {
      // Nothing new — a stale copy still beats dropping the spot.
      return cached && cached.place && cached.place.place_id ? withSpot(cached.place) : null;
    }
    cacheSet(query, place, token); // fire-and-forget upsert (stamps updated_at)
    return withSpot(place);
  } catch {
    // Network/quota problem → fall back to any cached copy, else drop.
    return cached && cached.place && cached.place.place_id ? withSpot(cached.place) : null;
  }
};

module.exports = { PLACES_KEY, mapWithConcurrency, placesAvailable, verifyPlace };
