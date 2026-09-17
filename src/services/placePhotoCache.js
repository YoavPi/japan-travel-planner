import { supabase, isSupabaseEnabled } from "../lib/supabase";

/* ══════════════════════════════════════════════════════════════
   placePhotoCache — client side of Phase B (the durable, shared photo
   cache). See db/migrations/supabase_migration_place_photos_cache.sql for
   the table shape/rationale and api/cache-place-photo.js for the write
   path. This file only ever reads `place_photos` directly (RLS allows
   public SELECT) and asks the server-side endpoint to write it — writes
   need the service-role key, which never reaches the client.

   Both functions are complete no-ops when Supabase isn't configured (the
   keyless public demo, /japan and /map?demo=1, must stay byte-identical)
   and NEVER throw — every failure (network, missing table/bucket before
   the owner finishes manual setup, RLS, anything) is swallowed and treated
   exactly like "no cache available", matching isSupabaseEnabled()'s
   existing fail-soft contract used everywhere else in this codebase.
   ══════════════════════════════════════════════════════════════ */

/* Single, obvious place to change the TTL later. A row older than this is
   treated as a miss so the caller re-resolves via Google and re-persists,
   refreshing it. */
export const PLACE_PHOTO_TTL_DAYS = 30;
const TTL_MS = PLACE_PHOTO_TTL_DAYS * 24 * 60 * 60 * 1000;

const CHUNK_SIZE = 100; // safety/future-proofing — not required at today's ~137-point worst case

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/* Batched lookup of cached photo URLs. Never throws; on any error (or when
   Supabase isn't configured) resolves to {}. Stale rows (refreshed_at older
   than PLACE_PHOTO_TTL_DAYS) are excluded — a miss for that key. */
export async function lookupPlacePhotos(keys) {
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [];
  if (!list.length || !isSupabaseEnabled()) return {};
  const now = Date.now();
  const out = {};
  try {
    const results = await Promise.all(
      chunk(list, CHUNK_SIZE).map((batch) =>
        supabase.from("place_photos").select("key,url,refreshed_at").in("key", batch),
      ),
    );
    for (const { data, error } of results) {
      if (error || !Array.isArray(data)) continue;
      for (const row of data) {
        if (!row || !row.key || !row.url) continue;
        const ts = Date.parse(row.refreshed_at || "");
        if (!Number.isFinite(ts) || now - ts > TTL_MS) continue; // stale → treat as a miss
        out[row.key] = row.url;
      }
    }
  } catch {
    return {};
  }
  return out;
}

/* The signed-in user's Supabase access token (mirrors src/services/aiTrip.js
   authToken()). Null when Supabase is off or there's no session. */
const authToken = async () => {
  if (!isSupabaseEnabled()) return null;
  try { const { data } = await supabase.auth.getSession(); return data?.session?.access_token || null; }
  catch { return null; }
};

/* Ask the server to download sourceUrl once and re-host it durably. Meant
   to be fired in the background (the caller shows the freshly-resolved
   Google url immediately and does not await this). Resolves the Storage
   URL on success, null on ANY failure — never throws. */
export async function persistPlacePhoto({ key, sourceUrl, placeId, lat, lng }) {
  if (!isSupabaseEnabled() || !key || !sourceUrl) return null;
  try {
    const token = await authToken();
    if (!token) return null; // endpoint requires auth — nothing to do for a guest
    const res = await fetch("/api/cache-place-photo", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ key, sourceUrl, placeId: placeId || null, lat: lat ?? null, lng: lng ?? null }),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return (json && typeof json.url === "string" && json.url) || null;
  } catch {
    return null;
  }
}

const placePhotoCache = { lookupPlacePhotos, persistPlacePhoto, PLACE_PHOTO_TTL_DAYS };
export default placePhotoCache;
