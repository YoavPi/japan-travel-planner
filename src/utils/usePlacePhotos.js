import { useEffect, useState } from "react";
import { getDetails, isPlacesEnabled } from "../services/googlePlaces";
import { storedRealPhoto } from "./placePhoto";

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
      // 1️⃣ the place's own Google Maps photo (hero image), via getDetails.
      const pid = placeIdOf(item);
      if (pid && isPlacesEnabled()) {
        try {
          const d = await getDetails(pid, { purpose: "photo" });
          if (d && isHttp(d.photoUrl)) return d.photoUrl;
        } catch { /* fall through to Street View */ }
      }
      // 2️⃣ Street View of the coordinates (fallback only).
      const c = coordsOf(item);
      if (c && KEY) {
        try {
          const r = await fetch(svMeta(c));
          const j = await r.json();
          if (j && j.status === "OK") return svImage(c);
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
    const next = {};
    (items || []).forEach((it) => {
      const key = photoKey(it);
      if (!key) return;
      const free = resolveFree(it);
      if (free) next[key] = free;
    });
    setMap(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [k]);
  return map;
};
