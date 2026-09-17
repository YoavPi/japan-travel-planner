import { useEffect, useState } from "react";
import { getDetails, isPlacesEnabled } from "../services/googlePlaces";
import { storedRealPhoto } from "./placePhoto";
import { lookupPlacePhotos, persistPlacePhoto } from "../services/placePhotoCache";

/* ══════════════════════════════════════════════════════════════
   usePlacePhotos — the REAL photo of a place, best source first.

   Split into TWO hooks (Phase A of the photo cost-model fix — see
   docs/architecture.md): a bulk render of a list must NEVER trigger a
   billed Google call just because it's on screen (that's how a
   137-point trip burned ~$4.66 of the shared budget on thumbnails
   nobody clicked, and — because photos share the same liveAvailable()
   gate as real search — silently degraded search to the offline
   simulation for the rest of the month). Only a single, on-demand
   lookup (the one card a user actually opened) may bill.

     usePlacePhoto(item)   — ONE item. May call getDetails() (billed).
     useCachedPlacePhotos(items) — an ARRAY. 100% free: photoName +
       storedRealPhoto() only. Never getDetails(), never Street View.

   Priority for usePlacePhoto (what Yoav asked for):
     1. the place's OWN main photo from Google Maps — via the Places
        SDK `getDetails(place_id)` (loads the SDK on demand, keyless
        MapLibre notwithstanding). This is the hero image you see on
        the Google Maps listing (e.g. the villa shot for a hotel).
     2. Google Street View of the coordinates — only when the place
        has no place_id or no Google photo (or a fetch problem).
     3. nothing → the caller shows a neutral "no photo" placeholder.

   Cached per session (module Map), each place resolved ≤1×, shared
   between BOTH hooks (a bulk render that already resolved a place's
   photoName won't be re-fetched by a later single lookup of the same
   key, and vice versa).

   Phase B (durable, shared cache — see db/migrations/
   supabase_migration_place_photos_cache.sql + api/cache-place-photo.js):
   BOTH hooks now also check the durable Supabase-backed cache before
   falling back to nothing / going billed. A hit there is still 100% free
   (a read, never a Google call), so it's checked from useCachedPlacePhotos
   too — the whole point is that a photo any user's billed lookup already
   resolved becomes free for everyone, forever (subject to the 30-day TTL).
   Only usePlacePhoto's billed ladder (getDetails / Street View) may persist
   a NEW resolution back into that cache, via persistPlacePhoto() — fired in
   the background, never awaited before showing the photo.
   ══════════════════════════════════════════════════════════════ */

const KEY = (process.env.REACT_APP_GOOGLE_MAPS_API_KEY || "").trim();

const coordsOf = (it) => {
  const lat = it?.coordinates?.lat ?? it?.lat;
  const lng = it?.coordinates?.lng ?? it?.lng;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
};

const placeIdOf = (it) => it?.place_id || it?.placeId || null;
/* Places API (New) photo RESOURCE NAME carried from the AI pipeline. */
const photoNameOf = (it) => it?.photoName || it?.photo_name || null;
const newPhotoUrl = (name) => `https://places.googleapis.com/v1/${name}/media?maxWidthPx=400&key=${KEY}`;

/* Stable per-place key: the place_id when we have one (so the same
   place shares a photo across days), else the rounded coordinates. */
export const photoKey = (it) => {
  const pid = placeIdOf(it);
  if (pid) return `pid:${pid}`;
  const c = coordsOf(it);
  return c ? `${c.lat.toFixed(5)},${c.lng.toFixed(5)}` : null;
};

const isHttp = (s) => typeof s === "string" && /^https?:\/\//i.test(s);

const svImage = (c) =>
  `https://maps.googleapis.com/maps/api/streetview?size=400x400&location=${c.lat},${c.lng}&fov=80&source=outdoor&key=${KEY}`;
const svMeta = (c) =>
  `https://maps.googleapis.com/maps/api/streetview/metadata?location=${c.lat},${c.lng}&source=outdoor&key=${KEY}`;

// Session cache: key → Promise<string|null>. Each place resolved ≤1×,
// shared by both the free (bulk) and billed (single) resolvers.
const CACHE = new Map();

// Session cache for the durable-cache BULK lookups only: key → url|null
// (null = already queried this session, no durable-cache hit). Keeps a
// repeated bulk render (remounts, other lists on the same page) from
// re-querying Supabase for keys already known this session.
const BULK_CACHE = new Map();

/* FREE-only resolution: photoName (no extra call) → storedRealPhoto
   (already-trusted, non-expiring). Never getDetails(), never Street
   View. Used for bulk list rendering. */
const resolveFree = (item) => {
  const pname = photoNameOf(item);
  if (pname && KEY) return newPhotoUrl(pname);
  return storedRealPhoto(item) || null;
};

/* Billed-eligible resolution for ONE item: photoName (free) → Place
   Details (billed) → Street View (fallback). Only ever invoked for a
   single, user-opened place — never for a bulk list. */
const resolveOne = (item, key) => {
  if (!CACHE.has(key)) {
    CACHE.set(key, (async () => {
      // 0️⃣ Places API (New) photo reference from the AI pipeline → sized 400px
      //    media URL, with NO extra Place-Details call (the cheap path).
      const pname = photoNameOf(item);
      if (pname && KEY) return newPhotoUrl(pname);

      const pid = placeIdOf(item);
      const c = coordsOf(item);

      // 0.5️⃣ Durable shared cache (Phase B) — a free Supabase Storage URL
      //     some earlier user's billed lookup already persisted for this
      //     exact key. A hit here is zero Google calls. Never throws.
      const cached = await lookupPlacePhotos([key]);
      if (cached && cached[key]) return cached[key];

      // 1️⃣ the place's own Google Maps photo (hero image), via getDetails.
      if (pid && isPlacesEnabled()) {
        try {
          const d = await getDetails(pid, { purpose: "photo" });
          if (d && isHttp(d.photoUrl)) {
            // Persist in the background — never block showing the photo on this.
            persistPlacePhoto({ key, sourceUrl: d.photoUrl, placeId: pid, lat: c?.lat, lng: c?.lng });
            return d.photoUrl;
          }
        } catch { /* fall through to Street View */ }
      }
      // 2️⃣ Street View of the coordinates (fallback only).
      if (c && KEY) {
        try {
          const r = await fetch(svMeta(c));
          const j = await r.json();
          if (j && j.status === "OK") {
            const url = svImage(c);
            persistPlacePhoto({ key, sourceUrl: url, placeId: pid, lat: c.lat, lng: c.lng });
            return url;
          }
        } catch { /* no coverage / offline */ }
      }
      return null;
    })());
  }
  return CACHE.get(key);
};

/* ONE item — may issue a single billed Place Details call, at most
   once per distinct key per page session (CACHE dedup). */
export const usePlacePhoto = (item) => {
  if (process.env.NODE_ENV !== "production" && Array.isArray(item)) {
    console.warn("[usePlacePhoto] received an array — use useCachedPlacePhotos(items) for bulk lists instead.");
  }
  const key = photoKey(item);
  const [url, setUrl] = useState(() => {
    const pname = photoNameOf(item);
    return pname && KEY ? newPhotoUrl(pname) : null;
  });
  useEffect(() => {
    if (!KEY || !key || !item) return undefined;
    let live = true;
    resolveOne(item, key).then((u) => {
      if (live && u) setUrl(u);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return url;
};

/* An ARRAY of items — 100% free. Only resolves photoName (no cost) and
   storedRealPhoto (already-trusted). NEVER calls getDetails() or
   Street View, no matter how many items are passed. Returns a
   { [photoKey(item)]: url } map; a key absent from the map means the
   caller should fall back to photoStrict()/NO_PHOTO. */
export const useCachedPlacePhotos = (items) => {
  const k = (items || []).map(photoKey).filter(Boolean).join("|");
  const [map, setMap] = useState({});
  useEffect(() => {
    let live = true;
    const next = {};
    const toQuery = [];
    (items || []).forEach((it) => {
      const key = photoKey(it);
      if (!key) return;
      const free = resolveFree(it);
      if (free) { next[key] = free; return; }
      // Not resolved for free — check the durable shared cache (still a
      // read, still 100% free, never getDetails()/Street View). Keys
      // already queried this session (BULK_CACHE) are answered instantly.
      if (BULK_CACHE.has(key)) {
        const durable = BULK_CACHE.get(key);
        if (durable) next[key] = durable;
      } else {
        toQuery.push(key);
      }
    });
    setMap(next);
    if (toQuery.length) {
      lookupPlacePhotos(toQuery).then((cached) => {
        toQuery.forEach((key) => BULK_CACHE.set(key, cached[key] || null));
        if (!live) return;
        const found = toQuery.filter((key) => cached[key]);
        if (!found.length) return;
        setMap((prev) => {
          const merged = { ...prev };
          found.forEach((key) => { merged[key] = cached[key]; });
          return merged;
        });
      });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [k]);
  return map;
};
