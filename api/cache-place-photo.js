/* ══════════════════════════════════════════════════════════════════════
   POST /api/cache-place-photo — Phase B (API half) of the photo cost-model
   fix. See db/migrations/supabase_migration_place_photos_cache.sql for the
   full design rationale — this is the write path that migration's header
   describes as "a separate, later task".

   Body: { key, sourceUrl, placeId?, lat?, lng? }
     • key       — photoKey() shape from src/utils/usePlacePhotos.js
                   ("pid:<place_id>" or rounded "<lat>,<lng>").
     • sourceUrl — a Google photo URL the CLIENT already resolved (Place
                   Details photo or Street View Static) — see
                   isAllowedPhotoHost in ./_lib/photoCache.js for exactly
                   which hosts/paths are trusted. This is client input
                   fetched server-side, so host validation here is a real
                   SSRF boundary, not a formality.

   What it does: downloads the bytes ONCE from Google, re-hosts them in our
   OWN `place-photos` Supabase Storage bucket, and upserts one row into
   `place_photos` pointing at that Storage URL — NEVER the Google url. This
   is the durable half of "search once, keep forever": every later reader
   (lookupPlacePhotos) gets our own storage URL, which never expires and
   never re-bills.

   FAILS SOFT, LOUDLY, ON THE SERVER: every failure path here returns a real
   HTTP error status — but per the design, the CLIENT (placePhotoCache.js's
   persistPlacePhoto) swallows all of them. This endpoint intentionally does
   NOT throw into an unhandled rejection; every branch below returns a
   response.

   If the `place_photos` table or `place-photos` bucket don't exist yet
   (the owner hasn't run the migration / created the bucket), the Storage
   upload or REST insert below simply comes back non-ok and this handler
   returns a 502 — it never crashes the function.

   Auth: same Supabase-JWT-bearer pattern as api/generate-trip.js /
   api/admin/overview.js — validate the caller's access token against
   /auth/v1/user with the anon key, no session state kept here.

   Rate limiting: a simple PER-INSTANCE in-memory counter (per-user hourly +
   a global daily cap), not a durable/cross-instance one. Chosen because (a)
   this is explicitly allowed to be unsophisticated, (b) it must work even
   before the place_photos table exists (no DB dependency to enforce it),
   and (c) Vercel serverless instances recycle often, so this is a soft
   brake on a single hot instance/user looping, not a hard global guarantee
   — the real backstops are Google Cloud's own quotas and the byte-size cap
   below. A future hardening could move this to a Supabase-row counter once
   the table is confirmed live.
   ══════════════════════════════════════════════════════════════════════ */

const config = { maxDuration: 30 };

const { isAllowedPhotoHost, inferSource, normalizeKey, storagePathFor } = require("./_lib/photoCache");

const SUPA_URL = process.env.REACT_APP_SUPABASE_URL || "";
const SUPA_ANON = process.env.REACT_APP_SUPABASE_ANON_KEY || "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const BUCKET = "place-photos";

const MAX_BYTES = Number(process.env.PHOTO_CACHE_MAX_BYTES || 2 * 1024 * 1024); // 2MB
const MAX_REDIRECTS = 3;
const CACHE_CONTROL = "public, max-age=31536000, immutable"; // 1 year — invalidation is via refreshed_at, not HTTP

const PER_USER_HOURLY_CAP = Number(process.env.PHOTO_CACHE_USER_HOURLY_CAP || 30);
const GLOBAL_DAILY_CAP = Number(process.env.PHOTO_CACHE_GLOBAL_DAILY_CAP || 2000);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/* Per-instance state — reset whenever the function cold-starts. See the
   rate-limiting note above for why this is intentionally simple. */
const userHits = new Map(); // userId -> timestamps (ms) within the last hour
let globalWindowStart = Date.now();
let globalCount = 0;

const withinUserLimit = (userId) => {
  const now = Date.now();
  const recent = (userHits.get(userId) || []).filter((t) => now - t < HOUR_MS);
  if (recent.length >= PER_USER_HOURLY_CAP) { userHits.set(userId, recent); return false; }
  recent.push(now);
  userHits.set(userId, recent);
  return true;
};
const withinGlobalLimit = () => {
  const now = Date.now();
  if (now - globalWindowStart > DAY_MS) { globalWindowStart = now; globalCount = 0; }
  if (globalCount >= GLOBAL_DAILY_CAP) return false;
  globalCount += 1;
  return true;
};

/* Verify + identify the caller from their Supabase access token — same
   pattern as api/generate-trip.js's getUser(). */
const getUser = async (token) => {
  if (!SUPA_URL || !SUPA_ANON || !token) return null;
  try {
    const r = await fetch(SUPA_URL + "/auth/v1/user", {
      headers: { apikey: SUPA_ANON, authorization: `Bearer ${token}` },
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? { id: u.id } : null;
  } catch { return null; }
};

/* Redirect hosts we'll follow once a request already passed
   isAllowedPhotoHost — Google's own photo endpoints 302 to their image CDN
   to actually serve the bytes. Anything else (e.g. a redirect to a private
   IP) aborts the fetch instead of being followed. */
const isAllowedRedirectHost = (hostname) =>
  /(^|\.)googleusercontent\.com$/i.test(hostname) ||
  /(^|\.)googleapis\.com$/i.test(hostname) ||
  /(^|\.)gstatic\.com$/i.test(hostname);

/* Cheap magic-byte sniff — don't trust content-type alone. */
const sniffIsImage = (buf) => {
  if (buf.length < 4) return false;
  const b = buf;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return true; // RIFF (WEBP)
  return false;
};

/* Fetch sourceUrl server-side, following only Google-owned redirect hosts,
   capped at MAX_BYTES, requiring an image/* content-type AND a real image
   magic-byte signature. Throws a short, safe-to-log Error on any rejection. */
const fetchImageBytes = async (url) => {
  let current = url;
  let resp;
  for (let hop = 0; ; hop++) {
    resp = await fetch(current, { redirect: "manual" });
    if (resp.status >= 300 && resp.status < 400) {
      if (hop >= MAX_REDIRECTS) throw new Error("too-many-redirects");
      const loc = resp.headers.get("location");
      if (!loc) throw new Error("redirect-without-location");
      let next;
      try { next = new URL(loc, current); } catch { throw new Error("bad-redirect-url"); }
      if (next.protocol !== "https:" || !isAllowedRedirectHost(next.hostname)) {
        throw new Error("disallowed-redirect-host");
      }
      current = next.toString();
      continue;
    }
    break;
  }
  if (!resp.ok) throw new Error(`source-fetch-failed-${resp.status}`);
  const contentType = (resp.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("not-an-image-content-type");
  const declaredLength = Number(resp.headers.get("content-length") || 0);
  if (declaredLength && declaredLength > MAX_BYTES) throw new Error("image-too-large");

  const arrayBuf = await resp.arrayBuffer();
  const bytes = Buffer.from(arrayBuf);
  if (bytes.length > MAX_BYTES) throw new Error("image-too-large");
  if (!sniffIsImage(bytes)) throw new Error("not-an-image-signature");
  return { bytes, contentType };
};

/* Upload to Supabase Storage via the REST API (service role — bypasses
   RLS), upsert:true. Returns the object's public URL. */
const uploadToStorage = async (path, bytes, contentType) => {
  const r = await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(path)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${SERVICE_KEY}`,
      apikey: SERVICE_KEY,
      "content-type": contentType || "application/octet-stream",
      "x-upsert": "true",
      "cache-control": CACHE_CONTROL,
    },
    body: bytes,
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    throw new Error(`storage-upload-failed-${r.status}: ${detail.slice(0, 200)}`);
  }
  return `${SUPA_URL}/storage/v1/object/public/${BUCKET}/${path}`;
};

/* Upsert the place_photos row via PostgREST (service role). */
const upsertRow = async (row) => {
  const r = await fetch(`${SUPA_URL}/rest/v1/place_photos`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${SERVICE_KEY}`,
      apikey: SERVICE_KEY,
      "content-type": "application/json",
      prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(row),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    throw new Error(`row-upsert-failed-${r.status}: ${detail.slice(0, 200)}`);
  }
};

async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method-not-allowed" });
  }
  if (!SUPA_URL || !SUPA_ANON || !SERVICE_KEY) {
    return res.status(503).json({ error: "not-configured", message: "Supabase env not set for this deployment." });
  }

  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() || null;
  const user = await getUser(token);
  if (!user) return res.status(401).json({ error: "auth-required" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};

  const key = normalizeKey(body.key);
  if (!key) return res.status(400).json({ error: "invalid-key" });

  const sourceUrl = typeof body.sourceUrl === "string" ? body.sourceUrl : "";
  if (!isAllowedPhotoHost(sourceUrl)) return res.status(400).json({ error: "disallowed-source-host" });

  if (!withinUserLimit(user.id)) return res.status(429).json({ error: "rate-limited-user" });
  if (!withinGlobalLimit()) return res.status(429).json({ error: "rate-limited-global" });

  const path = storagePathFor(key);
  if (!path) return res.status(400).json({ error: "invalid-key" }); // defensive; normalizeKey already validated

  try {
    const { bytes, contentType } = await fetchImageBytes(sourceUrl);
    const publicUrl = await uploadToStorage(path, bytes, contentType);
    const lat = Number.isFinite(body.lat) ? body.lat : null;
    const lng = Number.isFinite(body.lng) ? body.lng : null;
    await upsertRow({
      key,
      place_id: typeof body.placeId === "string" && body.placeId ? body.placeId : null,
      lat,
      lng,
      url: publicUrl,
      source: inferSource(sourceUrl),
      bytes: bytes.length,
      refreshed_at: new Date().toISOString(),
    });
    return res.status(200).json({ url: publicUrl });
  } catch (err) {
    return res.status(502).json({ error: "cache-failed", message: String((err && err.message) || err) });
  }
}

module.exports = handler;
module.exports.config = config;
