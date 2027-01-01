/* LLM transport shared by the AI endpoints: one model call + tolerant JSON
   extraction. Prompts and response validation stay with each endpoint. */

const { usageFromGemini } = require("./aiUsage");

/* LLM provider — Gemini when GEMINI_API_KEY is set (preferred), else Anthropic
   via LLM_API_KEY. Model overridable with GEMINI_MODEL / LLM_MODEL. */
const GEMINI_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
/* Gemini 3.x thinking budget. Bounded ("low") keeps latency and cost down and
   avoids MAX_TOKENS being hit mid-thinking; override via env if ever needed. */
const GEMINI_THINKING_LEVEL = process.env.GEMINI_THINKING_LEVEL || "low";
const ANTHROPIC_KEY = process.env.LLM_API_KEY || "";
const ANTHROPIC_MODEL = process.env.LLM_MODEL || "claude-sonnet-5";
const HAS_LLM = !!(GEMINI_KEY || ANTHROPIC_KEY);
const LLM_LABEL = GEMINI_KEY ? GEMINI_MODEL : ANTHROPIC_MODEL;

/* Pull the first JSON object out of an LLM reply, tolerating ```json fences
   or leading prose. Returns null on anything unparseable. */
const extractJson = (text) => {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)); }
  catch { return null; }
};

/* Salvage a TRUNCATED JSON object (Gemini hit the token limit mid-structure):
   keep everything up to the last fully-closed element, then close the still-open
   brackets so it parses. Turns a hard failure into the days that DID complete. */
const salvageJson = (raw) => {
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf("{");
  if (start === -1) return null;
  const s = body.slice(start);
  let inStr = false, esc = false, safeEnd = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "}" || ch === "]") safeEnd = i + 1; // a complete element just closed here
  }
  if (safeEnd === -1) return null;
  let out = s.slice(0, safeEnd).replace(/,\s*$/, "");
  // Recount open brackets on the truncated prefix and close them in order.
  inStr = false; esc = false; const stack = [];
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  while (stack.length) out += stack.pop();
  try { return JSON.parse(out); } catch { return null; }
};

/* `thinkingLevel` is a Gemini 3.x generationConfig field. If this deployment's
   model/endpoint does not accept it, the API answers 400 "Unknown name …" — we
   remember that and drop the field for the rest of the process, exactly like
   placesNewDisabled below. Never let a config knob take generation down. */
let thinkingLevelUnsupported = false;

const geminiRequest = async (system, user, withThinking, { temperature, maxOutputTokens }) => {
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(GEMINI_MODEL) + ":generateContent?key=" + GEMINI_KEY;
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: {
        temperature,
        maxOutputTokens,
        responseMimeType: "application/json",
        ...(withThinking ? { thinkingLevel: GEMINI_THINKING_LEVEL } : {}),
      },
    }),
  });
};

const callGemini = async (system, user, opts) => {
  let resp = await geminiRequest(system, user, !thinkingLevelUnsupported, opts);
  if (!resp.ok && resp.status === 400 && !thinkingLevelUnsupported) {
    const probe = await resp.text().catch(() => "");
    if (/thinking/i.test(probe)) {
      // The field is the problem, not the prompt — disable it and retry once.
      thinkingLevelUnsupported = true;
      console.warn("[ai-generate] thinkingLevel rejected by the API — continuing without it");
      resp = await geminiRequest(system, user, false, opts);
    } else {
      throw new Error(`Gemini request failed (400): ${probe.slice(0, 300)}`);
    }
  }
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new Error(`Gemini request failed (${resp.status}): ${detail.slice(0, 300)}`);
  }
  const data = await resp.json();
  const candidateCount = Array.isArray(data.candidates) ? data.candidates.length : 0;
  const cand = candidateCount ? data.candidates[0] : null;
  const rawParts = (cand && cand.content && cand.content.parts) || [];
  // Thought parts (thinking summaries) are not text output — drop them before
  // joining so a future summaries-enabled response can't corrupt extractJson.
  const parts = Array.isArray(rawParts) ? rawParts.filter((p) => !(p && p.thought === true)) : [];
  const text = parts.map((p) => p.text || "").join("");
  const finishReason = (cand && cand.finishReason) || null;
  const blockReason = (data.promptFeedback && data.promptFeedback.blockReason) || null;
  /* Truncated output = JSON cut off mid-structure. Report it (plus the other
     diagnostic fields) so callLLM can try to salvage the completed days, decide
     whether to retry, and — if it gives up — attach a real reason to the error
     instead of only a generic Hebrew sentence. */
  const usage = usageFromGemini(data);
  return {
    text,
    truncated: finishReason === "MAX_TOKENS",
    usage,
    finishReason,
    blockReason,
    candidateCount,
    textLength: text.length,
  };
};

const callAnthropic = async (system, user, { anthropicMaxTokens }) => {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: anthropicMaxTokens, system, messages: [{ role: "user", content: user }] }),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new Error(`LLM request failed (${resp.status}): ${detail.slice(0, 300)}`);
  }
  const data = await resp.json();
  const text = Array.isArray(data.content) ? data.content.map((b) => b.text || "").join("") : "";
  return { text, truncated: data.stop_reason === "max_tokens" };
};

/* One model call. Defaults are the trip-generation settings. */
const callModel = (system, user, { temperature = 0.8, maxOutputTokens = 16384, anthropicMaxTokens = 4096 } = {}) => {
  const opts = { temperature, maxOutputTokens, anthropicMaxTokens };
  return GEMINI_KEY ? callGemini(system, user, opts) : callAnthropic(system, user, opts);
};

module.exports = { HAS_LLM, LLM_LABEL, callModel, extractJson, salvageJson };
