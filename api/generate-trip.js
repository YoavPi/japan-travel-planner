/* ══════════════════════════════════════════════════════════════════════
   /api/generate-trip — Vercel Serverless Function (Node.js runtime).

   INITIATIVE 01 · AI trip generation. Server-side ONLY — the LLM key and
   the server Places key never touch the client bundle.

   Pipeline:
     1. Receive { destination, dayCount, pace, preferences, transport }.
     2. Ask an LLM (Anthropic Claude) for a day-partitioned list of REAL
        places (JSON only), sized to the requested pace.
     3. Verify EVERY place against Google Places Text Search — keep only
        places that resolve to a real listing (hallucination guard).
     4. Order each day's verified places by nearest-neighbour (haversine)
        so the route has no needless backtracking.
     5. Return a normalized { days:[{ dayNumber, city, spots:[…] }], meta }.
        The client maps this into the app's tripData schema.

   Env (set in Vercel → Project → Settings → Environment Variables):
     • GEMINI_API_KEY           — Google Gemini key (preferred). If absent,
                                  LLM_API_KEY (Anthropic) is used instead.
     • GEMINI_MODEL / LLM_MODEL — optional model overrides (defaults:
                                  "gemini-2.0-flash" / "claude-sonnet-5").
     • GEMINI_THINKING_LEVEL    — optional Gemini 3.x thinking-budget override
                                  (default "low"; thinking tokens bill as
                                  output tokens, so keep this bounded).
     • GOOGLE_PLACES_SERVER_KEY — Google key with Places API enabled and NO
                                  HTTP-referrer restriction (required for the
                                  server-side Text Search). Falls back to
                                  REACT_APP_GOOGLE_MAPS_API_KEY, which usually
                                  fails server-side because it is referrer-locked.
   ══════════════════════════════════════════════════════════════════════ */

const config = { maxDuration: 60 };

/* Rate limiting — WEEKLY per-user cap + a min gap between requests (cost guard
   until paid subscriptions exist). Overridable via env. */
const WEEKLY_LIMIT = Number(process.env.AI_WEEKLY_LIMIT || 3); // trips/user/week
const COOLDOWN_MS = Number(process.env.AI_COOLDOWN_MS || 120000); // 2 min between requests
const { unwrapDays } = require("./_lib/tripShape");
const {
  ADMIN_EMAILS, getUser, weekResetsAt, countThisWeek, lastGenerationAt, recordGeneration, logError,
} = require("./_lib/access");
const { HAS_LLM, LLM_LABEL, callModel, extractJson, salvageJson } = require("./_lib/llm");
const { PLACES_KEY, mapWithConcurrency, verifyPlace } = require("./_lib/places");

/* Hard cap: 3–4 real places per day keeps the LLM output small (no truncation)
   AND minimises paid Google Places lookups. relaxed→3, otherwise→4. */
const PACE_SPOTS = { relaxed: 3, balanced: 4, intense: 4 };
const MAX_DAYS = 14;
const MAX_SPOTS_PER_DAY = 4;

/* ── helpers ─────────────────────────────────────────────────────────── */

const clampInt = (v, lo, hi, dflt) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};

/* Haversine distance in km between two {lat,lng}. */
const haversineKm = (a, b) => {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

/* Greedy nearest-neighbour ordering, starting from the first spot. */
const orderByProximity = (spots) => {
  if (spots.length <= 2) return spots;
  const remaining = spots.slice();
  const ordered = [remaining.shift()];
  while (remaining.length) {
    const last = ordered[ordered.length - 1];
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(last, remaining[i]);
      if (d < bestD) { bestD = d; bestI = i; }
    }
    ordered.push(remaining.splice(bestI, 1)[0]);
  }
  return ordered;
};

/* ── the LLM step ────────────────────────────────────────────────────── */

const { buildPrompt } = require("./_lib/prompt");

/* finishReason values that indicate a near-zero-output response (blocked or
   otherwise unusable) rather than a long, expensively-generated one. Cheap to
   retry — unlike a long truncated (MAX_TOKENS) reply, which is left alone. */
const BLOCKED_FINISH_REASONS = new Set(["SAFETY", "RECITATION", "OTHER"]);

const callLLM = async (payload) => {
  const { system, user } = buildPrompt(payload);
  // Up to 2 attempts: the model occasionally returns an empty/blocked or
  // truncated candidate. Each attempt: normal parse → unwrap known wrong
  // shapes → salvage the completed days → retry. A salvaged plan may have
  // fewer days than asked, which still beats a hard error.
  let lastTruncated = false;
  let usage = { prompt: null, output: null, total: null };
  let lastDetail = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const call = await callModel(system, user);
    lastTruncated = call.truncated;
    if (call.usage) usage = call.usage;
    // Diagnostic snapshot of THIS attempt — carried on the thrown Error if
    // every attempt fails, so the failure is debuggable after the fact.
    // Model output / API status fields only — never the user's own free-text.
    lastDetail = {
      finishReason: call.finishReason ?? null,
      blockReason: call.blockReason ?? null,
      candidateCount: call.candidateCount ?? null,
      textLength: call.textLength ?? (call.text || "").length,
      usage,
      snippet: (call.text || "").slice(0, 200),
    };
    let parsed = unwrapDays(extractJson(call.text));
    if (!parsed || !Array.isArray(parsed.days) || parsed.days.length === 0) {
      parsed = unwrapDays(salvageJson(call.text));
    }
    if (parsed && Array.isArray(parsed.days) && parsed.days.length > 0) {
      parsed.usage = usage;
      return parsed; // { description?, days: [{ dayNumber, city, title?, spots }], usage }
    }
    // Retry a cheap, essentially-EMPTY/blocked response — either no candidate
    // at all, or a candidate cut short by safety/recitation/other filtering.
    // A long truncated reply that salvaged nothing is expensive to re-run and
    // would risk the 60s function limit — fail friendly instead of retrying it.
    const looksBlocked = call.candidateCount === 0 || BLOCKED_FINISH_REASONS.has(call.finishReason);
    if (!looksBlocked && (call.text || "").length > 400) break;
  }
  const message = lastTruncated
    ? "המסלול שביקשתם ארוך מדי לעיבוד בבת אחת. נסו פחות ימים או קצב רגוע יותר."
    : "לא הצלחנו לבנות מסלול הפעם. נסו שוב או שנו מעט את היעד/ההעדפות.";
  const err = new Error(message);
  err.detail = lastDetail;
  throw err;
};

/* ── handler ─────────────────────────────────────────────────────────── */

async function handler(req, res) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim() || null;

  // AUTH — generation is for signed-in users only (block guests). Also gates the
  // GET quota endpoint. Identified via the caller's Supabase access token.
  const user = await getUser(token);
  if (!user) {
    return res.status(401).json({ error: "auth-required", message: "יש להתחבר כדי לבנות מסלול עם AI." });
  }
  const userId = user.id;
  const isAdmin = ADMIN_EMAILS.includes(user.email); // unlimited, still counted

  // GET → the caller's current weekly quota (so the UI can show "X/10"), no work done.
  if (req.method === "GET") {
    const usedWeek = await countThisWeek(userId, token);
    return res.status(200).json({
      limit: isAdmin ? null : WEEKLY_LIMIT,
      used: usedWeek,
      remaining: isAdmin ? null : Math.max(0, WEEKLY_LIMIT - usedWeek),
      resetsAt: weekResetsAt().toISOString(),
      admin: isAdmin,
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!HAS_LLM) return res.status(503).json({ error: "missing-llm-key", message: "No LLM key configured (set GEMINI_API_KEY or LLM_API_KEY)." });
  if (!PLACES_KEY) return res.status(503).json({ error: "missing-places-key", message: "No server Google Places key configured." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};

  const destination = String(body.destination || "").trim();
  if (!destination) return res.status(400).json({ error: "missing-destination" });
  const dayCount = clampInt(body.dayCount, 1, MAX_DAYS, 3);
  const spotsPerDay = clampInt(PACE_SPOTS[body.pace] || body.spotsPerDay, 2, MAX_SPOTS_PER_DAY, 4);

  // COOLDOWN + WEEKLY CAP — enforced for regular users; admins bypass both
  // (still counted). Cost stays bounded by the ₪50/mo Gemini spend cap.
  if (!isAdmin) {
    const last = await lastGenerationAt(userId, token);
    if (last && Date.now() - last < COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((COOLDOWN_MS - (Date.now() - last)) / 1000);
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({ error: "cooldown", retryAfterSec, message: `רגע אחד — אפשר לבנות מסלול חדש כל ${Math.round(COOLDOWN_MS / 60000)} דקות. נסו שוב בעוד ${retryAfterSec} שניות.` });
    }
  }
  const usedWeek = await countThisWeek(userId, token);
  if (!isAdmin && usedWeek >= WEEKLY_LIMIT) {
    return res.status(429).json({
      error: "weekly-limit",
      limit: WEEKLY_LIMIT, used: usedWeek, remaining: 0,
      resetsAt: weekResetsAt().toISOString(),
      message: `הגעת למכסת המסלולים השבועית ב-AI (${WEEKLY_LIMIT}/${WEEKLY_LIMIT}). המכסה מתחדשת בתחילת השבוע הבא! בינתיים אפשר להמשיך להוסיף ולערוך מקומות ידנית.`,
    });
  }

  try {
    // 1–2. Ask the LLM for a day-partitioned draft (honoring instructions,
    //      transport modes, and any refine request).
    const draft = await callLLM({
      destination, dayCount, spotsPerDay,
      preferences: body.preferences, transport: body.transport,
      instructions: body.instructions,
      party: body.party || null,
      restrictions: body.restrictions || null,
      refine: (body.refine || "").trim() || null,
      previous: body.previous || null,
      focus: body.focus || null, // chosen region/cities → hard (FOCUS) prompt constraint
    });
    const draftDays = draft.days;

    // 3. Verify every spot against Google Places, in parallel, dropping
    //    anything that doesn't resolve (hallucination guard). We also
    //    de-duplicate by place_id across the whole trip.
    const seen = new Set();
    const outDays = [];
    for (const d of draftDays.slice(0, dayCount)) {
      const spots = Array.isArray(d.spots) ? d.spots.slice(0, MAX_SPOTS_PER_DAY) : [];
      const verified = (await mapWithConcurrency(spots, 6, (s) => verifyPlace(s, token, { city: d.city, destination })))
        .filter(Boolean)
        .filter((s) => { if (seen.has(s.place_id)) return false; seen.add(s.place_id); return true; });
      // 4. Order the day by proximity.
      const ordered = orderByProximity(verified);
      outDays.push({
        dayNumber: outDays.length + 1,
        city: d.city || destination,
        title: (d.title || "").trim() || null,
        spots: ordered,
      });
    }

    const keptCount = outDays.reduce((n, d) => n + d.spots.length, 0);
    if (keptCount === 0) {
      await logError({ userId, destination, dayCount, stage: "verify", message: "no-verified-places" }, token);
      return res.status(422).json({ error: "no-verified-places", message: "No suggested places could be verified on Google Places." });
    }

    // Count this successful generation against the user's weekly quota.
    await recordGeneration(userId, token, {
      usage: draft.usage,
      kind: (body.refine || "").trim() ? "refine" : "create",
    });

    return res.status(200).json({
      destination,
      dayCount: outDays.length,
      description: (draft.description || "").trim() || null,
      days: outDays,
      meta: {
        model: LLM_LABEL, verifiedSpots: keptCount,
        weeklyLimit: isAdmin ? null : WEEKLY_LIMIT,
        used: usedWeek + 1,
        remaining: isAdmin ? null : Math.max(0, WEEKLY_LIMIT - usedWeek - 1),
        resetsAt: weekResetsAt().toISOString(),
        admin: isAdmin,
      },
    });
  } catch (err) {
    await logError({
      userId, destination, dayCount, stage: "generate",
      message: String(err && err.message || err),
      detail: (err && err.detail) || null,
    }, token);
    return res.status(502).json({ error: "generation-failed", message: String(err && err.message || err) });
  }
}

module.exports = handler;
module.exports.config = config;
