/* Caller identity, weekly quota counting and failure logging shared by the AI
   endpoints (/api/generate-trip, /api/import-trip). */

const { generationRow, QUOTA_FILTER } = require("./aiUsage");

/* Cost controls (Supabase-backed). Both degrade gracefully — if Supabase env
   is missing or a call fails, generation still works (Google Cloud quotas are
   the hard backstop). */
const SUPA_URL = process.env.REACT_APP_SUPABASE_URL || "";
const SUPA_ANON = process.env.REACT_APP_SUPABASE_ANON_KEY || "";

/* ── Supabase REST helpers (cost controls) ───────────────────────────── */

const supaFetch = (path, { token, method = "GET", body, headers = {} } = {}) =>
  fetch(SUPA_URL + path, {
    method,
    headers: {
      apikey: SUPA_ANON,
      authorization: `Bearer ${token || SUPA_ANON}`,
      "content-type": "application/json",
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

/* Admins bypass the weekly cap + cooldown (still counted). Configurable via
   ADMIN_EMAILS (comma-separated); defaults to the owner. */
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "yoav.pintel@gmail.com")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

/* Verify + identify the caller from their Supabase access token. */
const getUser = async (token) => {
  if (!SUPA_URL || !SUPA_ANON || !token) return null;
  try {
    const r = await supaFetch("/auth/v1/user", { token });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? { id: u.id, email: (u.email || "").toLowerCase() } : null;
  } catch { return null; }
};

/* Start of the current week (Sunday 00:00 UTC) — the weekly quota window. */
const weekStart = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay()); // back to Sunday
  return d;
};
/* When the weekly quota resets (next Sunday 00:00 UTC). */
const weekResetsAt = () => { const d = weekStart(); d.setUTCDate(d.getUTCDate() + 7); return d; };

/* This user's uses of one quota since the start of this week. A failed count
   returns `onError`: 0 lets the request through, Infinity blocks it. */
const countThisWeek = async (userId, token, { quota = "generate", onError = 0 } = {}) => {
  try {
    const r = await supaFetch(
      `/rest/v1/ai_generations?user_id=eq.${userId}&created_at=gte.${weekStart().toISOString()}&select=id${QUOTA_FILTER[quota]}`,
      { token, headers: { Prefer: "count=exact" } });
    if (!r.ok) return onError;
    const cr = r.headers.get("content-range") || "";
    const total = cr.includes("/") ? Number(cr.split("/")[1]) : NaN;
    if (Number.isFinite(total)) return total;
    const rows = await r.json();
    return Array.isArray(rows) ? rows.length : onError;
  } catch { return onError; }
};

/* Timestamp (ms) of this user's most recent generation — for the cooldown gap. */
const lastGenerationAt = async (userId, token) => {
  try {
    const r = await supaFetch(
      `/rest/v1/ai_generations?user_id=eq.${userId}&select=created_at&order=created_at.desc&limit=1${QUOTA_FILTER.generate}`,
      { token });
    if (!r.ok) return 0;
    const rows = await r.json();
    const ts = Array.isArray(rows) && rows[0] ? Date.parse(rows[0].created_at) : NaN;
    return Number.isFinite(ts) ? ts : 0;
  } catch { return 0; }
};

/* Resolves to whether the row was actually stored. */
const recordGeneration = async (userId, token, meta = {}) => {
  try {
    const r = await supaFetch("/rest/v1/ai_generations", {
      token, method: "POST",
      body: generationRow(userId, meta),
      headers: { Prefer: "return=minimal" },
    });
    return r.ok;
  } catch { return false; }
};

/* Log a generation FAILURE for our own daily review — the user only ever sees a
   calm generic message, but we keep the real reason. Goes to the Vercel function
   logs (always) AND, best-effort, an `ai_errors` table (durable).
   `info.detail`, when present, is the structured diagnostic object attached to
   the thrown Error by callLLM (finishReason/blockReason/candidateCount/
   textLength/usage/snippet) — model output and API status fields ONLY, never
   the user's own free-text (instructions/restrictions). */
const logError = async (info, token) => {
  try { console.error("[ai-generate] failure", JSON.stringify(info)); } catch { /* noop */ }
  if (!SUPA_URL || !SUPA_ANON) return;
  try {
    await supaFetch("/rest/v1/ai_errors", {
      token, method: "POST",
      body: {
        user_id: info.userId || null,
        message: String(info.message || "").slice(0, 500),
        context: {
          destination: info.destination || null,
          dayCount: info.dayCount || null,
          stage: info.stage || null,
          ...(info.detail ? { detail: info.detail } : {}),
        },
      },
      headers: { Prefer: "return=minimal" },
    });
  } catch { /* best-effort — never block the response on logging */ }
};

module.exports = {
  SUPA_URL, SUPA_ANON, supaFetch, ADMIN_EMAILS, getUser, weekResetsAt,
  countThisWeek, lastGenerationAt, recordGeneration, logError,
};
