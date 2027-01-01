/* ══════════════════════════════════════════════════════════════════════
   /api/import-trip — Vercel Serverless Function (Node.js runtime).

   Imports a trip the user already planned in a spreadsheet. Two steps, with
   the user's approval between them because only the second one costs real
   money (each uncached Google lookup is billed):

     POST { action:"parse", sheets:[{ name, rows:[[cell]] }] }
       → the LLM reads the structure; importShape checks it against the sheet.
     POST { action:"resolve", destination, items:[{ name, city }] }
       → { places:[place|null] }, aligned with `items`. Nothing is dropped.

   Sheet content is never logged. Env: same keys as /api/generate-trip, plus
     • IMPORT_WEEKLY_LIMIT       — built imports per user per week (default 2)
     • IMPORT_PARSE_WEEKLY_LIMIT — files read per user per week (default 6)
   ══════════════════════════════════════════════════════════════════════ */

const config = { maxDuration: 300 };

const {
  ADMIN_EMAILS, getUser, weekResetsAt, countThisWeek, recordGeneration, logError,
} = require("./_lib/access");
const { HAS_LLM, callModel, extractJson } = require("./_lib/llm");
const { PLACES_KEY, mapWithConcurrency, placesAvailable, verifyPlace } = require("./_lib/places");
const { LIMITS, normalizeGrid, buildDraft } = require("./_lib/importShape");
const { buildImportPrompt } = require("./_lib/importPrompt");

const WEEKLY_LIMIT = Number(process.env.IMPORT_WEEKLY_LIMIT || 2);
const PARSE_LIMIT = Number(process.env.IMPORT_PARSE_WEEKLY_LIMIT || 6);

const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

const readSheet = async (rows, onUsage) => {
  const { system, user } = buildImportPrompt(rows);
  const call = await callModel(system, user, { temperature: 0.1, maxOutputTokens: 40000, anthropicMaxTokens: 32000 });
  if (call.usage) await onUsage(call.usage);
  const detail = { finishReason: call.finishReason ?? null, blockReason: call.blockReason ?? null, textLength: (call.text || "").length, usage: call.usage || null };
  // A truncated answer would silently miss the end of the trip — refuse it.
  if (call.truncated) throw Object.assign(new Error("הקובץ ארוך מדי לקריאה אחת. פצלו אותו לשני קבצים ונסו שוב."), { code: "too-large", detail });
  const parsed = extractJson(call.text);
  if (!parsed) throw Object.assign(new Error("unparseable-model-reply"), { detail });
  return parsed;
};

async function handler(req, res) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() || null;
  const user = await getUser(token);
  if (!user) return res.status(401).json({ error: "auth-required", message: "יש להתחבר כדי לייבא טיול." });
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method-not-allowed" });
  }
  if (!HAS_LLM || !PLACES_KEY) return res.status(503).json({ error: "not-configured" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  body = body || {};
  const { action } = body;
  if (action !== "parse" && action !== "resolve") return res.status(400).json({ error: "bad-action" });

  const isAdmin = ADMIN_EMAILS.includes(user.email);
  const used = (quota) => countThisWeek(user.id, token, { quota, onError: Infinity });
  const limitReached = (limit, message) => res.status(429).json({ error: "weekly-limit", resetsAt: weekResetsAt().toISOString(), message: message(limit) });
  const buildsMessage = (n) => `הגעתם למכסת הייבוא השבועית (${n}). היא מתחדשת ביום ראשון.`;
  const readsMessage = (n) => `קראנו כבר ${n} קבצים השבוע. המכסה מתחדשת ביום ראשון.`;

  if (!isAdmin) {
    const builds = await used("import_resolve");
    if (builds === Infinity) return res.status(503).json({ error: "quota-unavailable" });
    if (builds >= WEEKLY_LIMIT) return limitReached(WEEKLY_LIMIT, buildsMessage);
  }

  /* Take a quota slot BEFORE spending, then count again with our own row
     included: of any number of parallel requests, at most `limit` can see a
     count within it. Returns true when the response was already sent. */
  const blockedByQuota = async (quota, limit, message) => {
    if (!isAdmin) {
      const before = await used(quota);
      if (before !== Infinity && before >= limit) { limitReached(limit, message); return true; }
    }
    const recorded = await recordGeneration(user.id, token, { kind: quota });
    if (isAdmin) return false;
    const after = recorded ? await used(quota) : Infinity;
    if (after === Infinity) { res.status(503).json({ error: "quota-unavailable" }); return true; }
    if (after > limit) { limitReached(limit, message); return true; }
    return false;
  };

  try {
    if (action === "parse") {
      const rows = normalizeGrid(body.sheets);
      if (await blockedByQuota("import", PARSE_LIMIT, readsMessage)) return undefined;
      // Token counts are only known afterwards, and rows are insert-only.
      const parsed = await readSheet(rows, (usage) => recordGeneration(user.id, token, { usage, kind: "import_usage" }));
      return res.status(200).json(buildDraft(parsed, rows));
    }

    const items = (Array.isArray(body.items) ? body.items : [])
      .map((it) => ({ name: text(it && it.name, 120), city: text(it && it.city, 80) }));
    if (!items.length || items.some((it) => !it.name)) return res.status(400).json({ error: "bad-items" });
    if (items.length > LIMITS.places) return res.status(422).json({ error: "too-many-places", message: `אפשר לייבא עד ${LIMITS.places} מקומות בבת אחת.` });

    // Don't spend a build on an outage: lookups would all come back empty.
    if (!(await placesAvailable())) {
      await logError({ userId: user.id, stage: "import-resolve", message: "places-unavailable" }, token);
      return res.status(503).json({ error: "places-unavailable", message: "החיפוש ב-Google Maps לא זמין כרגע. נסו שוב מאוחר יותר; הייבוא לא נוצל מהמכסה." });
    }
    if (await blockedByQuota("import_resolve", WEEKLY_LIMIT, buildsMessage)) return undefined;

    const destination = text(body.destination, 80);
    const keyOf = (it) => `${it.name}|${it.city}`.toLowerCase();
    const unique = [...new Map(items.map((it) => [keyOf(it), it])).values()];
    const found = new Map();
    await mapWithConcurrency(unique, 10, async (it) => {
      const p = await verifyPlace(it, token, { destination });
      found.set(keyOf(it), p && {
        name: p.name, place_id: p.place_id, address: p.address || "", lat: p.lat, lng: p.lng,
        rating: p.rating ?? null, photo_name: p.photo_name || null,
      });
    });
    return res.status(200).json({ places: items.map((it) => found.get(keyOf(it)) || null) });
  } catch (err) {
    // Coded errors are written for the user and describe their file.
    if (err && err.code && !err.detail) return res.status(422).json({ error: err.code, message: err.message });
    await logError({ userId: user.id, stage: `import-${action}`, message: String((err && err.message) || err), detail: (err && err.detail) || null }, token);
    if (err && err.code) return res.status(422).json({ error: err.code, message: err.message });
    return res.status(502).json({ error: "import-failed" });
  }
}

module.exports = handler;
module.exports.config = config;
