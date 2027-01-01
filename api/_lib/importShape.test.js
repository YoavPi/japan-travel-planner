const test = require("node:test");
const assert = require("node:assert");
const { normalizeGrid, buildDraft, coordsFromText, LIMITS } = require("./importShape");
const { buildImportPrompt } = require("./importPrompt");

const grid = (...rows) => normalizeGrid([{ name: "טיול", rows }]);
const day = (items, extra = {}) => ({ n: 1, date: null, city: "Tokyo", items, ...extra });
const names = (d) => d.items.map((i) => i.name);

test("row ids keep the sheet's real row numbers across blank rows", () => {
  assert.deepStrictEqual(grid(["a"], [null, ""], ["b"]).map((r) => r.id), ["s1r1", "s1r3"]);
});

test("notes are copied verbatim from the sheet, never from the model", () => {
  const rows = grid(["Senso-ji", "להגיע  מוקדם!!", "¥500"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Senso-ji", n: ["B", "C"], note: "reworded" }])] }, rows);
  assert.strictEqual(out.days[0].items[0].note, "להגיע  מוקדם!! · ¥500");
});

test("a row the model ignored is surfaced", () => {
  const rows = grid(["Senso-ji"], ["Ueno Park"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Senso-ji" }])] }, rows);
  assert.deepStrictEqual(out.leftovers.map((l) => l.text), ["Ueno Park"]);
});

test("headings are listed separately, not lost", () => {
  const rows = grid(["שם המקום"], ["Senso-ji"]);
  const out = buildDraft({ headings: ["s1r1"], days: [day([{ r: "s1r2", c: "A", name: "Senso-ji" }])] }, rows);
  assert.deepStrictEqual([out.leftovers.length, out.structural[0].text], [0, "שם המקום"]);
});

test("invented rows and invented names are rejected", () => {
  const rows = grid(["Senso-ji"], ["Ueno Park"]);
  const out = buildDraft({ days: [day([
    { r: "s1r1", c: "A", name: "Senso-ji" }, { r: "s9r9", c: "A", name: "Ghost" }, { r: "s1r2", c: "A", name: "Tokyo Tower" },
  ])] }, rows);
  assert.deepStrictEqual(names(out.days[0]), ["Senso-ji"]);
  assert.deepStrictEqual(out.leftovers.map((l) => l.text), ["Ueno Park"]);
});

test("order and repeat visits are preserved", () => {
  const rows = grid(["Hotel"], ["Museum"], ["Hotel"]);
  const out = buildDraft({ days: [day([1, 2, 3].map((n) => ({ r: `s1r${n}`, c: "A", name: n === 2 ? "Museum" : "Hotel" })))] }, rows);
  assert.deepStrictEqual(names(out.days[0]), ["Hotel", "Museum", "Hotel"]);
});

test("a place missed inside a multi-place cell is surfaced", () => {
  const rows = grid(["Senso-ji\nUeno Park\nAkihabara"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Senso-ji" }, { r: "s1r1", c: "A", name: "Akihabara" }])] }, rows);
  assert.deepStrictEqual(out.leftovers.map((l) => l.text), ["Ueno Park"]);
});

test("unclaimed cells join the note; date, city, weekday and time repeats do not", () => {
  const rows = grid(["2027-03-12", "יום שישי", "טוקיו", "Senso-ji", "09:00", "הזמנה 771"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "D", name: "Senso-ji", t: "9:00" }], { date: "2027-03-12", cityLocal: "טוקיו" })] }, rows);
  assert.strictEqual(out.days[0].items[0].note, "הזמנה 771");
  assert.strictEqual(out.days[0].items[0].time, "09:00");
});

test("text around a name in its own cell is kept", () => {
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "שיבויה" }])] }, grid(["ערב: שיבויה"]));
  assert.strictEqual(out.days[0].items[0].note, "ערב: שיבויה");
});

test("continuation rows become part of the note", () => {
  const rows = grid(["Senso-ji"], ["", "לקנות כרטיס"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Senso-ji", x: ["s1r2"] }])] }, rows);
  assert.strictEqual(out.days[0].items[0].note, "לקנות כרטיס");
  assert.strictEqual(out.leftovers.length, 0);
});

test("dated days sort, keep gaps as rest days and set startDate", () => {
  const rows = grid(["A1"], ["B1"]);
  const out = buildDraft({ days: [
    day([{ r: "s1r2", c: "A", name: "B1" }], { n: null, date: "2027-03-03" }),
    day([{ r: "s1r1", c: "A", name: "A1" }], { n: null, date: "2027-02-28" }),
  ] }, rows);
  assert.strictEqual(out.startDate, "2027-02-28");
  assert.deepStrictEqual(out.days.map((d) => d.items.length), [1, 0, 0, 1]);
});

test("numbered days keep gaps, and startDate needs every day dated", () => {
  const rows = grid(["A1"], ["B1"]);
  const out = buildDraft({ days: [
    day([{ r: "s1r1", c: "A", name: "A1" }], { date: "2027-02-28" }), day([{ r: "s1r2", c: "A", name: "B1" }], { n: 3 }),
  ] }, rows);
  assert.strictEqual(out.startDate, null);
  assert.strictEqual(out.days.length, 3);
});

test("a repeated day header merges into one day", () => {
  const rows = grid(["A1"], ["B1"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "A1" }]), day([{ r: "s1r2", c: "A", name: "B1" }])] }, rows);
  assert.deepStrictEqual(out.days.map(names), [["A1", "B1"]]);
});

test("unassigned places stay apart", () => {
  const out = buildDraft({ days: [], unassigned: [{ r: "s1r1", c: "A", name: "teamLab" }] }, grid(["teamLab"]));
  assert.strictEqual(out.unassigned[0].name, "teamLab");
});

test("limits are explicit errors, not silent cuts", () => {
  const n = LIMITS.places + 1;
  const rows = grid(...Array.from({ length: n }, (_, i) => [`Place ${i}x`]));
  const items = rows.map((r, i) => ({ r: r.id, c: "A", name: `Place ${i}x` }));
  assert.throws(() => buildDraft({ days: [day(items)] }, rows), { code: "too-many-places" });
  assert.throws(() => buildDraft({ days: [day([], { n: 1 }), day([], { n: 99 })] }, grid(["a"])), { code: "too-many-days" });
  assert.throws(() => normalizeGrid([{ name: "x", rows: [["y".repeat(LIMITS.cellChars + 1)]] }]), { code: "too-large" });
  assert.throws(() => normalizeGrid([{ name: "x", rows: [[""]] }]), { code: "empty-sheet" });
  assert.throws(() => buildDraft({ days: [] }, grid(["a"])), { code: "no-places" });
});

test("coordinates come only from a full Google Maps link", () => {
  assert.deepStrictEqual(coordsFromText("https://www.google.com/maps/place/X/@34.9671,135.7727,17z"), { lat: 34.9671, lng: 135.7727 });
  assert.strictEqual(coordsFromText("https://maps.app.goo.gl/abc"), null);
  assert.strictEqual(coordsFromText("note @34.9671,135.7727"), null);
});

test("the prompt carries sheet names and non-empty cells keyed by column", () => {
  const { user } = buildImportPrompt(normalizeGrid([{ name: "קיוטו", rows: [["", "Kiyomizu"]] }]));
  assert.strictEqual(user, '{"sheet":"קיוטו"}\ns1r1 {"B":"Kiyomizu"}');
});

test("a stop keeps its own city on a travel day", () => {
  const rows = grid(["Senso-ji"], ["Fushimi Inari"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Senso-ji" }, { r: "s1r2", c: "A", name: "Fushimi Inari", city: "Kyoto" }])] }, rows);
  assert.deepStrictEqual(out.days[0].items.map((i) => i.city), ["Tokyo", "Kyoto"]);
});

const multi = (cell, ...found) => buildDraft({ days: [day(found.map((name) => ({ r: "s1r1", c: "A", name })))] }, grid([cell]));

test("places missed in a shared cell surface even when names overlap", () => {
  assert.deepStrictEqual(multi("Senso-ji, Skytree + Ueno Park", "Senso-ji", "Skytree").leftovers.map((l) => l.text), ["+ Ueno Park"]);
  assert.deepStrictEqual(multi("Shinjuku Gyoen\nShinjuku", "Shinjuku Gyoen").leftovers.map((l) => l.text), ["Shinjuku"]);
  assert.strictEqual(multi("Shinjuku Gyoen\nShinjuku", "Shinjuku", "Shinjuku Gyoen").leftovers.length, 0);
});

test("a remark beside one name of a shared cell stays with that stop", () => {
  const out = multi("Senso-ji - buy omamori, closes 17:00\nAmeyoko", "Senso-ji", "Ameyoko");
  assert.deepStrictEqual(out.days[0].items.map((i) => i.note), ["Senso-ji - buy omamori, closes 17:00", ""]);
  assert.strictEqual(out.leftovers.length, 0);
});

test("words that look like weekdays and bare numbers are kept", () => {
  const rows = grid(["Skytree", "Sunset", "Monjayaki", "Wedding", "1", "12.3"]);
  const out = buildDraft({ days: [day([{ r: "s1r1", c: "A", name: "Skytree" }], { date: "2027-03-12" })] }, rows);
  assert.strictEqual(out.days[0].items[0].note, "Sunset · Monjayaki · Wedding · 1 · 12.3");
});

test("a day-number column under its header is not copied into notes", () => {
  const rows = grid(["יום", "מקום"], ["1", "Skytree"]);
  const out = buildDraft({ headings: ["s1r1"], days: [day([{ r: "s1r2", c: "B", name: "Skytree" }])] }, rows);
  assert.strictEqual(out.days[0].items[0].note, "");
});

test("a name that says more than its cell is rejected", () => {
  assert.throws(() => multi("Hotel", "Hotel Gracery Shinjuku"), { code: "no-places" });
});

test("a linked name keeps its link and its exact location, and the model sees a stub", () => {
  const cell = "Senso-ji https://www.google.com/maps/place/X/@35.7148,139.7967,17z";
  const item = multi(cell, "Senso-ji").days[0].items[0];
  assert.deepStrictEqual([item.lat, item.note], [35.7148, cell.slice(9)]);
  assert.ok(buildImportPrompt(grid([cell])).user.includes("Senso-ji <link>"));
});
