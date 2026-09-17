const test = require("node:test");
const assert = require("node:assert");
const { isAllowedPhotoHost, inferSource, normalizeKey, storagePathFor } = require("./photoCache");

/* ── isAllowedPhotoHost — SSRF guard ─────────────────────────────────── */

test("isAllowedPhotoHost accepts the real Google hosts/paths this app generates", () => {
  assert.strictEqual(
    isAllowedPhotoHost("https://maps.googleapis.com/maps/api/streetview?size=400x400&location=35,135&key=x"),
    true,
  );
  assert.strictEqual(
    isAllowedPhotoHost("https://places.googleapis.com/v1/places/ChIJabc/photos/xyz/media?maxWidthPx=400&key=x"),
    true,
  );
  assert.strictEqual(
    isAllowedPhotoHost("https://maps.googleapis.com/maps/api/place/js/PhotoService.GetPhoto?photo_reference=abc"),
    true,
  );
  assert.strictEqual(
    isAllowedPhotoHost("https://maps.googleapis.com/maps/api/place/photo?maxwidth=600&photoreference=abc&key=x"),
    true,
  );
});

test("isAllowedPhotoHost rejects classic SSRF targets", () => {
  assert.strictEqual(isAllowedPhotoHost("http://169.254.169.254/latest/meta-data/"), false);
  assert.strictEqual(isAllowedPhotoHost("file:///etc/passwd"), false);
  assert.strictEqual(isAllowedPhotoHost("http://localhost/x"), false);
  assert.strictEqual(isAllowedPhotoHost("http://evil.com/maps.googleapis.com"), false);
  assert.strictEqual(isAllowedPhotoHost("https://evil.com/maps.googleapis.com"), false);
  assert.strictEqual(isAllowedPhotoHost("http://8.8.8.8/"), false);
});

test("isAllowedPhotoHost rejects a right host with a disallowed path, http instead of https, and garbage", () => {
  assert.strictEqual(isAllowedPhotoHost("https://maps.googleapis.com/maps/api/js?key=x"), false);
  assert.strictEqual(isAllowedPhotoHost("http://maps.googleapis.com/maps/api/streetview?location=35,135"), false);
  assert.strictEqual(isAllowedPhotoHost(""), false);
  assert.strictEqual(isAllowedPhotoHost(null), false);
  assert.strictEqual(isAllowedPhotoHost(undefined), false);
  assert.strictEqual(isAllowedPhotoHost("not a url"), false);
  assert.strictEqual(isAllowedPhotoHost("https://maps.googleapis.com.evil.com/maps/api/streetview"), false);
});

/* ── inferSource ─────────────────────────────────────────────────────── */

test("inferSource distinguishes streetview vs places on the same host", () => {
  assert.strictEqual(inferSource("https://maps.googleapis.com/maps/api/streetview?location=35,135"), "streetview");
  assert.strictEqual(inferSource("https://maps.googleapis.com/maps/api/place/photo?photoreference=abc"), "places");
  assert.strictEqual(inferSource("https://places.googleapis.com/v1/x/media"), "places");
  assert.strictEqual(inferSource("not a url"), null);
});

/* ── normalizeKey ────────────────────────────────────────────────────── */

test("normalizeKey accepts real photoKey() shapes", () => {
  assert.strictEqual(normalizeKey("pid:ChIJN1t_tDeuEmsRUsoyG83frY4"), "pid:ChIJN1t_tDeuEmsRUsoyG83frY4");
  assert.strictEqual(normalizeKey("35.01160,135.76810"), "35.01160,135.76810");
  assert.strictEqual(normalizeKey("-33.86880,151.20930"), "-33.86880,151.20930");
});

test("normalizeKey rejects garbage, injection attempts, and malformed shapes", () => {
  assert.strictEqual(normalizeKey(""), null);
  assert.strictEqual(normalizeKey(null), null);
  assert.strictEqual(normalizeKey(undefined), null);
  assert.strictEqual(normalizeKey(123), null);
  assert.strictEqual(normalizeKey("../../etc/passwd"), null);
  assert.strictEqual(normalizeKey("pid:../../etc/passwd"), null);
  assert.strictEqual(normalizeKey("pid:"), null);
  assert.strictEqual(normalizeKey("'; DROP TABLE place_photos; --"), null);
  assert.strictEqual(normalizeKey("35.0116,135.7681"), null); // wrong decimal precision
  assert.strictEqual(normalizeKey("200.00000,135.76810"), null); // out of range lat
  assert.strictEqual(normalizeKey("pid:has space"), null);
  assert.strictEqual(normalizeKey("a".repeat(400)), null); // overly long
});

/* ── storagePathFor ──────────────────────────────────────────────────── */

test("storagePathFor is deterministic and sanitized", () => {
  assert.strictEqual(storagePathFor("pid:ChIJN1t_tDeuEmsRUsoyG83frY4"), "pid_ChIJN1t_tDeuEmsRUsoyG83frY4.jpg");
  assert.strictEqual(storagePathFor("35.01160,135.76810"), "35.01160_135.76810.jpg");
  assert.strictEqual(storagePathFor("pid:ChIJabc"), storagePathFor("pid:ChIJabc"));
});

test("storagePathFor returns null for an invalid key rather than building an unsafe path", () => {
  assert.strictEqual(storagePathFor("../../etc/passwd"), null);
  assert.strictEqual(storagePathFor(""), null);
});
