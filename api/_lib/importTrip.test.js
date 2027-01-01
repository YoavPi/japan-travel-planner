/* Handler-level tests for /api/import-trip with all network calls stubbed. */
const test = require("node:test");
const assert = require("node:assert");

Object.assign(process.env, {
  GEMINI_API_KEY: "k", GOOGLE_PLACES_SERVER_KEY: "p", ADMIN_EMAILS: "admin@example.com",
  REACT_APP_SUPABASE_URL: "https://supa.test", REACT_APP_SUPABASE_ANON_KEY: "a",
});
const handler = require("../import-trip");

const reply = (body, status = 200, headers = {}) => ({
  ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: (k) => headers[k] || null },
});

const call = async (body, { used = {}, llm = {}, finish = "STOP", guest = false, insertStatus = 201, countStatus = 200, method = "POST", outage = false } = {}) => {
  const log = { lookups: [], records: [], errors: [], order: [] };
  global.fetch = async (url, o = {}) => {
    const u = String(url);
    if (u.includes("/auth/v1/user")) return guest ? reply({}, 401) : reply({ id: "u1", email: "user@example.com" });
    if (u.includes("/ai_generations")) {
      if (o.method === "POST") { log.records.push(JSON.parse(o.body)); log.order.push("record"); return reply({}, insertStatus); }
      const kind = /kind=eq\.(\w+)/.exec(u)[1];
      const own = log.records.filter((r) => r.kind === kind).length;
      return reply([], countStatus, { "content-range": `0-0/${(used[kind] || 0) + own}` });
    }
    if (u.includes("/ai_errors")) { log.errors.push(o.body); return reply({}, 201); }
    if (u.includes("/place_cache")) return reply([]);
    if (u.includes("generativelanguage")) log.order.push("model");
    if (u.includes("generativelanguage")) return reply({ usageMetadata: { totalTokenCount: 7 }, candidates: [{ finishReason: finish, content: { parts: [{ text: JSON.stringify(llm) }] } }] });
    if (u.includes("places.googleapis")) {
      if (o.headers["X-Goog-FieldMask"] === "places.id") return reply({}, outage ? 429 : 200);
      const q = JSON.parse(o.body).textQuery; log.lookups.push(q); log.order.push("lookup");
      return reply(q.startsWith("Missing") ? {} : { places: [{ id: `id:${q}`, location: { latitude: 1, longitude: 2 }, displayName: { text: q } }] });
    }
    throw new Error(`unexpected ${u}`);
  };
  const out = { log };
  const res = { setHeader() {}, status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  const quiet = console.error; console.error = () => {};
  try { await handler({ method, headers: { authorization: "Bearer t" }, body }, res); } finally { console.error = quiet; }
  return out;
};

const sheets = [{ name: "a", rows: [["Senso-ji", "סוד"]] }];
const llm = { title: "t", destination: "Japan", days: [{ n: 1, city: "Tokyo", items: [{ r: "s1r1", c: "A", name: "Senso-ji", n: ["B"] }] }] };

test("parse returns a draft and records the import kind", async () => {
  const r = await call({ action: "parse", sheets }, { llm });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.days[0].items[0].note, "סוד");
  assert.deepStrictEqual(r.log.records.map((x) => [x.kind, x.total_tokens]), [["import", null], ["import_usage", 7]]);
  assert.strictEqual(r.log.lookups.length, 0);
});

test("a truncated model reply is an error, never a partial trip", async () => {
  const r = await call({ action: "parse", sheets }, { llm, finish: "MAX_TOKENS" });
  assert.deepStrictEqual([r.status, r.body.error], [422, "too-large"]);
  assert.deepStrictEqual(r.log.order.slice(0, 2), ["record", "model"]); // failed reads count too
});

test("sheet content never reaches the error log", async () => {
  const r = await call({ action: "parse", sheets }, { llm: "סוד", finish: "MAX_TOKENS" });
  assert.strictEqual(r.log.errors.length, 1);
  assert.ok(!r.log.errors[0].includes("סוד") && !r.log.errors[0].includes("Senso"));
});

test("resolve keeps order and repeats, returns null for misses, looks each place up once", async () => {
  const items = ["Hotel", "Missing", "Hotel"].map((name) => ({ name, city: "Tokyo" }));
  const r = await call({ action: "resolve", destination: "Japan", items });
  assert.deepStrictEqual(r.body.places.map((p) => p && p.place_id), ["id:Hotel, Tokyo", null, "id:Hotel, Tokyo"]);
  assert.strictEqual(r.log.lookups.length, 2);
});

test("resolve is metered before any billed lookup, and blocked if it cannot be", async () => {
  const body = { action: "resolve", items: [{ name: "A", city: "" }] };
  assert.strictEqual((await call(body)).log.order[0], "record");
  const failed = await call(body, { insertStatus: 500 });
  assert.deepStrictEqual([failed.status, failed.log.lookups.length], [503, 0]);
  const noCount = await call(body, { countStatus: 500 });
  assert.deepStrictEqual([noCount.status, noCount.log.lookups.length], [503, 0]);
});

test("quota, size, auth and method limits hold", async () => {
  const resolve = (n) => ({ action: "resolve", items: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })) });
  assert.strictEqual((await call(resolve(1), { used: { import_resolve: 2 } })).status, 429);
  assert.strictEqual((await call({ action: "parse", sheets }, { used: { import: 6 } })).status, 429);
  const big = await call(resolve(201));
  assert.deepStrictEqual([big.status, big.log.records.length, big.log.lookups.length], [422, 0, 0]);
  assert.strictEqual((await call(resolve(1), { guest: true })).status, 401);
  assert.strictEqual((await call(null, { method: "GET" })).status, 405);
});

test("the slot is re-counted after being taken, so parallel requests cannot all pass", async () => {
  // Another request's row landed between our first count and our insert.
  let counts = 0;
  const run = call({ action: "resolve", items: [{ name: "A" }] }, { used: { get import_resolve() { return counts++ < 2 ? 1 : 2; } } });
  const r = await run;
  assert.deepStrictEqual([r.status, r.log.lookups.length], [429, 0]);
});

test("a Google outage does not use up a build", async () => {
  const r = await call({ action: "resolve", items: [{ name: "A" }] }, { outage: true });
  assert.deepStrictEqual([r.status, r.body.error, r.log.records.length], [503, "places-unavailable", 0]);
});
