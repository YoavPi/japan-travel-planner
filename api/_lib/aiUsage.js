/* Pure helpers for recording AI-generation usage. No I/O — unit-tested. */

const num = (v) => (Number.isFinite(v) ? v : null);

/* Extract token counts from a Gemini generateContent response. */
function usageFromGemini(data) {
  const m = (data && data.usageMetadata) || {};
  return { prompt: num(m.promptTokenCount), output: num(m.candidatesTokenCount), total: num(m.totalTokenCount) };
}

const KINDS = new Set(["create", "refine", "import", "import_resolve", "import_usage"]);

/* PostgREST filters splitting the shared ai_generations table into separate
   quotas. Rows older than the `kind` column are null and count as generations. */
const QUOTA_FILTER = {
  generate: "&or=(kind.is.null,kind.in.(create,refine))",
  import: "&kind=eq.import",
  import_resolve: "&kind=eq.import_resolve",
};

/* Build the ai_generations insert row. */
function generationRow(userId, { usage = {}, kind = "create" } = {}) {
  return {
    user_id: userId,
    prompt_tokens: usage.prompt ?? null,
    output_tokens: usage.output ?? null,
    total_tokens: usage.total ?? null,
    kind: KINDS.has(kind) ? kind : "create",
  };
}

module.exports = { usageFromGemini, generationRow, QUOTA_FILTER };
