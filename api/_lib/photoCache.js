/* ══════════════════════════════════════════════════════════════════════
   photoCache — pure helpers for the place-photo durable cache (Phase B).
   No I/O here — everything is a plain function so it's unit-testable with
   `npm run test:api` (see photoCache.test.js). The endpoint that actually
   fetches/uploads bytes (api/cache-place-photo.js) imports these.

   isAllowedPhotoHost(url) — SSRF guard for the endpoint's server-side fetch
   of a CLIENT-SUPPLIED url. Only the Google image hosts this app's OWN
   client code already generates as photo sources are accepted:
     • maps.googleapis.com   — Street View Static (/maps/api/streetview) AND
                                the legacy Places SDK PhotoService redirect
                                (place.photos[0].getUrl(), src/services/
                                googlePlaces.js getDetails()) — both live
                                under /maps/api/... on this host.
     • places.googleapis.com — Places API (New) photo media
                                (/v1/<photo-resource>/media).
   Everything else is rejected — including a host that merely CONTAINS one
   of these strings (e.g. "http://evil.com/maps.googleapis.com") — because
   the check is against the parsed hostname, never the raw string.

   normalizeKey(key) — validates a primary-key value against photoKey()'s
   actual output shape (src/utils/usePlacePhotos.js): either `pid:<id>`
   (a Google place_id — letters/digits/underscore/hyphen only) or rounded
   coordinates "<lat>,<lng>" at 5 decimal places. This value is a DB primary
   key written with the service-role key (bypasses RLS) — validated
   strictly, not best-effort.

   storagePathFor(key) — deterministic Storage object path for an already-
   normalized key. Sanitizes to a safe path segment and appends a stable
   extension (bytes are always re-encoded/stored as-is under a synthetic
   .jpg name; Storage doesn't require the extension to match the actual
   content-type, which is set separately on upload).
   ══════════════════════════════════════════════════════════════════════ */

const ALLOWED_HOSTS = new Set(["maps.googleapis.com", "places.googleapis.com"]);

/* Path allow-list per host — only the exact shapes this app's own code
   generates (see src/utils/usePlacePhotos.js svImage/svMeta/newPhotoUrl and
   src/services/googlePlaces.js getDetails()'s PhotoService.getUrl()). */
const isAllowedPath = (hostname, pathname) => {
  if (hostname === "maps.googleapis.com") {
    return (
      /^\/maps\/api\/streetview\/?$/.test(pathname) ||
      /^\/maps\/api\/place\/(photo|js\/PhotoService\.GetPhoto)\/?$/i.test(pathname)
    );
  }
  if (hostname === "places.googleapis.com") {
    return /^\/v1\/.+\/media$/.test(pathname);
  }
  return false;
};

function isAllowedPhotoHost(url) {
  if (typeof url !== "string" || !url) return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== "https:") return false; // no http:, file:, etc.
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(hostname)) return false;
  return isAllowedPath(hostname, parsed.pathname);
}

/* Which cache "source" a URL that already passed isAllowedPhotoHost came
   from — for the place_photos.source column ("places" | "streetview"). */
function inferSource(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "places.googleapis.com") return "places";
  if (hostname === "maps.googleapis.com") {
    return /streetview/i.test(parsed.pathname) ? "streetview" : "places";
  }
  return null;
}

/* pid:<place_id> — Google place_ids are URL-safe base64-ish (letters,
   digits, - and _), commonly ~27+ chars but not fixed-length; bound the
   length generously rather than assume an exact size. */
const PID_RE = /^pid:[A-Za-z0-9_-]{4,300}$/;
/* "<lat>,<lng>" — photoKey() always rounds to exactly 5 decimal places. */
const COORD_RE = /^-?\d{1,3}\.\d{5},-?\d{1,3}\.\d{5}$/;

function normalizeKey(key) {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 320) return null;
  if (PID_RE.test(trimmed)) return trimmed;
  if (COORD_RE.test(trimmed)) {
    const [lat, lng] = trimmed.split(",").map(Number);
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return trimmed;
  }
  return null;
}

function storagePathFor(key) {
  const normalized = normalizeKey(key);
  if (!normalized) return null;
  const safe = normalized.replace(/[^A-Za-z0-9_.-]/g, "_");
  return `${safe}.jpg`;
}

module.exports = { isAllowedPhotoHost, inferSource, normalizeKey, storagePathFor };
