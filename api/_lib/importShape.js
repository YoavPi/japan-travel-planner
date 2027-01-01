/* ══════════════════════════════════════════════════════════════════════
   importShape — turns an uploaded sheet + the LLM's reading of it into a trip
   draft. No I/O — unit-tested.

   The LLM only POINTS at the sheet (row id + column letters). Everything the
   user wrote is copied from the sheet by this code, so the model can neither
   reword a note nor silently lose a row: any content it did not account for
   comes back in `leftovers` for the user to decide on.
   ══════════════════════════════════════════════════════════════════════ */

const LIMITS = { sheets: 30, rows: 1500, cols: 40, cellChars: 1000, totalChars: 120000, days: 45, places: 200 };

const fail = (code, message) => Object.assign(new Error(message), { code });

const str = (v) => (v == null ? "" : String(v)).trim();
const norm = (v) => str(v).toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
/* The name must come FROM the cell — a name that says more than the cell does
   was embellished by the model. */
const contains = (cell, name) => !!norm(name) && norm(cell).includes(norm(name));

const colLetter = (i) => (i < 26 ? "" : String.fromCharCode(64 + Math.floor(i / 26))) + String.fromCharCode(65 + (i % 26));
const colIndex = (letter) => {
  const s = str(letter).toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(s)) return -1;
  return [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
};

/* Validate the client's grid. Returns [{ id, sheet, cells:[string] }] holding
   only rows with content. Too much data is an explicit error, never a cut. */
const normalizeGrid = (sheets) => {
  if (!Array.isArray(sheets) || !sheets.length) throw fail("empty-sheet", "לא מצאנו תוכן בקובץ.");
  if (sheets.length > LIMITS.sheets) throw fail("too-large", "יש בקובץ יותר מדי גיליונות. השאירו רק את הגיליונות של הטיול.");
  const rows = [];
  let chars = 0;
  sheets.forEach((sheet, si) => {
    (Array.isArray(sheet && sheet.rows) ? sheet.rows : []).forEach((raw, ri) => {
      const cells = (Array.isArray(raw) ? raw : []).map(str);
      if (!cells.some(Boolean)) return;
      if (cells.length > LIMITS.cols && cells.slice(LIMITS.cols).some(Boolean)) {
        throw fail("too-large", "יש בגיליון יותר מדי עמודות. השאירו רק את העמודות של הטיול.");
      }
      if (cells.some((c) => c.length > LIMITS.cellChars)) {
        throw fail("too-large", `יש בקובץ תא ארוך מדי (מעל ${LIMITS.cellChars} תווים). קצרו אותו ונסו שוב.`);
      }
      chars += cells.reduce((n, c) => n + c.length, 0);
      rows.push({ id: `s${si + 1}r${ri + 1}`, sheet: str(sheet.name).slice(0, 80), cells: cells.slice(0, LIMITS.cols) });
    });
  });
  if (!rows.length) throw fail("empty-sheet", "לא מצאנו תוכן בקובץ.");
  if (rows.length > LIMITS.rows || chars > LIMITS.totalChars) {
    throw fail("too-large", "הקובץ גדול מדי לקריאה אחת. השאירו רק את הגיליונות של הטיול ונסו שוב.");
  }
  return rows;
};

const validIso = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(v));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.toISOString().slice(0, 10) === m[0] ? m[0] : null;
};
const isoDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const validTime = (v) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(str(v));
  return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
};

/* Exact coordinates inside a full Google Maps link — saves a billed lookup. */
const coordsFromText = (text) => {
  if (!/google\.[a-z.]+\/maps|maps\.google\./i.test(text)) return null;
  const m = /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/.exec(text) || /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(text)
    || /[?&]q(?:uery)?=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i.exec(text);
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
};

const CATEGORIES = new Set(["אטרקציה", "מסעדה", "קפה", "קניות", "טבע", "מוזיאון", "מלון"]);
const TRANSIT = new Set(["flight", "train", "bus", "ferry", "car"]);
const WEEKDAY = /^(?:יום\s+(?:ראשון|שני|שלישי|רביעי|חמישי|שישי|[א-ו]['׳]?)|שבת|(?:sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)\.?|(?:sun|mon|tues|wednes|thurs|fri|satur)day)$/i;
const DAY_HEADER = /^(?:יום|ימים|מס.*יום|תאריך|day|days|date)\b|^(?:יום|תאריך)$/i;

/* A cell that only repeats what the day/stop already says (its date, number,
   city, weekday, time) carries nothing to preserve. Bare numbers are ambiguous
   (a price? a ticket count?), so they need a day/date column header. */
const isRedundant = (cell, day, items, header) => {
  if (WEEKDAY.test(cell)) return true;
  const dayColumn = DAY_HEADER.test(header);
  const num = /^(יום|day)?\s*(\d{1,2})$/i.exec(cell);
  if (num && day && (num[1] || dayColumn) && Number(num[2]) === day.n) return true;
  if (day) {
    if ([day.city, day.cityLocal, ...items.map((it) => it.city)].some((c) => c && norm(c) === norm(cell))) return true;
    if (day.date && /^[\d\s./-]+$/.test(cell)) {
      const [y, m, d] = day.date.split("-").map(Number);
      const parts = (cell.match(/\d+/g) || []).map(Number);
      const sameDate = parts.every((p) => [y, y % 100, m, d].includes(p)) && parts.includes(d) && parts.includes(m);
      if (sameDate && (parts.length === 3 || (parts.length === 2 && dayColumn))) return true;
    }
  }
  const time = validTime(cell);
  return !!time && items.some((it) => it.time === time || it.endTime === time);
};

const ONLY_LINKS = /^(?:https?:\/\/\S+\s*)+$/i;

/* Account for every character of a cell that holds stop names. Each name is
   struck out of the line it came from; a line that held one name keeps its
   extra text as that stop's note, anything else is returned as unplaced. */
const settleNameCell = (cell, items) => {
  const lines = cell.split("\n").map((text) => ({ text: text.trim(), rest: text, owners: [] })).filter((l) => l.text);
  const struck = new Set();
  [...items].sort((a, b) => b.name.length - a.name.length).forEach((item) => {
    if (struck.has(norm(item.name))) return;   // one cell shared by several days
    const line = lines.find((l) => l.rest.toLowerCase().includes(item.name.toLowerCase()))
      || lines.find((l) => norm(l.rest) === norm(item.name));
    if (!line) return;                          // not accounted for → its text stays unplaced
    struck.add(norm(item.name));
    const at = line.rest.toLowerCase().indexOf(item.name.toLowerCase());
    line.rest = at === -1 ? "" : `${line.rest.slice(0, at)}\n${line.rest.slice(at + item.name.length)}`;
    line.owners.push(item);
  });
  const unplaced = [];
  lines.forEach(({ text, rest, owners }) => {
    if (!norm(rest)) return;
    if (owners.length === 1) owners[0].notes.push(ONLY_LINKS.test(rest.trim()) ? rest.trim() : text);
    else unplaced.push(...(owners.length ? rest.split(/[\n,;•]+/) : [text]).map(str).filter(norm));
  });
  return unplaced;
};

const buildDraft = (parsed, rows) => {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const claims = new Map(rows.map((r) => [r.id, { items: [], cols: new Set() }]));
  const attached = new Set();   // rows folded whole into another row's note
  let seq = 0;

  const readItem = (raw, day) => {
    const row = raw && byId.get(str(raw.r));
    const name = str(raw && raw.name);
    if (!row || !name) return null;
    let col = colIndex(raw.c);
    if (!(row.cells[col] && contains(row.cells[col], name))) col = row.cells.findIndex((c) => contains(c, name));
    if (col === -1) return null;   // not in the sheet → the row surfaces as a leftover
    const claim = claims.get(row.id);
    if (claim.items.some((o) => o.item.day === day && o.col === col && norm(o.item.name) === norm(name))) return null;

    const noteCols = [...new Set((Array.isArray(raw.n) ? raw.n : []).map(colIndex))]
      .filter((i) => i !== col && row.cells[i]);
    const notes = noteCols.map((i) => row.cells[i]);
    (Array.isArray(raw.x) ? raw.x : []).forEach((id) => {
      const extra = byId.get(str(id));
      if (!extra || extra === row || attached.has(extra.id)) return;
      attached.add(extra.id);
      notes.push(extra.cells.filter(Boolean).join(" · "));
    });
    noteCols.forEach((i) => claim.cols.add(i));
    claim.cols.add(col);

    const item = {
      id: `i${++seq}`, name, query: str(raw.q).slice(0, 120) || name, day, notes,
      city: str(raw.city).slice(0, 80) || (day ? day.city : ""),
      kind: TRANSIT.has(raw.k) ? raw.k : "place",
      category: CATEGORIES.has(raw.cat) ? raw.cat : "אטרקציה",
      time: validTime(raw.t), endTime: validTime(raw.t2),
      from: str(raw.from).slice(0, 80), to: str(raw.to).slice(0, 80),
    };
    claim.items.push({ item, col });
    return item;
  };

  /* ── days: merge repeated headers of the same day ── */
  const days = [];
  (Array.isArray(parsed && parsed.days) ? parsed.days : []).forEach((raw) => {
    if (!raw || typeof raw !== "object") return;
    const date = validIso(raw.date);
    const n = Number.isInteger(raw.n) ? raw.n : null;
    let day = days.find((d) => (date && d.date ? d.date === date : n != null && d.n === n));
    if (!day) {
      day = { n, date, city: str(raw.city).slice(0, 80), cityLocal: str(raw.cityLocal).slice(0, 80), items: [] };
      days.push(day);
    }
    (Array.isArray(raw.items) ? raw.items : []).forEach((it) => {
      const item = readItem(it, day);
      if (item) day.items.push(item);
    });
  });
  const unassigned = (Array.isArray(parsed && parsed.unassigned) ? parsed.unassigned : [])
    .map((it) => readItem(it, null)).filter(Boolean);

  /* ── coverage: everything else the user wrote ── */
  const headings = new Set((Array.isArray(parsed && parsed.headings) ? parsed.headings : []).map(str));
  const headerOf = (row, i) => {
    const head = rows.find((r) => headings.has(r.id) && r.sheet === row.sheet && r.cells[i] && r.cells.filter(Boolean).length > 1);
    return head ? head.cells[i] : "";
  };
  const leftovers = [], structural = [];
  rows.forEach((row) => {
    const { items, cols } = claims.get(row.id);
    const push = (list, text) => list.push({ id: `${row.id}-${list.length}`, sheet: row.sheet, text });
    if (!items.length) {
      if (!attached.has(row.id)) push(headings.has(row.id) ? structural : leftovers, row.cells.filter(Boolean).join(" · "));
      return;
    }
    const own = items.map((o) => o.item);
    row.cells.forEach((cell, i) => {
      if (!cell) return;
      const named = items.filter((o) => o.col === i).map((o) => o.item);
      if (!named.length) {
        if (!cols.has(i) && !isRedundant(cell, own[0].day, own, headerOf(row, i))) own[0].notes.push(cell);
        return;
      }
      settleNameCell(cell, named).forEach((text) => push(leftovers, text));
    });
    if (own.length === 1 && own[0].kind === "place") Object.assign(own[0], coordsFromText(row.cells.join(" ")) || {});
  });

  const publish = ({ day, notes, ...item }) => ({ ...item, note: [...new Set(notes)].join(" · ") });

  /* ── numbering: keep rest days the sheet skips over ── */
  const dated = days.length > 0 && days.every((d) => d.date);
  const numbered = !dated && days.length > 0 && days.every((d) => d.n != null);
  const pos = dated ? (d) => isoDiff(days[0].date, d.date) : numbered ? (d) => d.n - days[0].n : null;
  if (dated) days.sort((a, b) => a.date.localeCompare(b.date));
  if (numbered) days.sort((a, b) => a.n - b.n);
  const outDays = [];
  for (const d of days) {
    const target = pos ? pos(d) : outDays.length;
    if (target >= LIMITS.days) throw fail("too-many-days", `אפשר לייבא עד ${LIMITS.days} ימים. בדקו את התאריכים בקובץ או פצלו אותו.`);
    while (outDays.length < target) {
      const prev = outDays[outDays.length - 1];
      outDays.push({ city: prev.city, cityLocal: prev.cityLocal, items: [] });
    }
    outDays.push({ city: d.city, cityLocal: d.cityLocal, items: d.items.map(publish) });
  }

  const places = [...outDays.flatMap((d) => d.items), ...unassigned].length;
  if (!places) throw fail("no-places", "לא זיהינו מקומות בקובץ. ודאו שהגיליון מכיל את רשימת המקומות של הטיול.");
  if (places > LIMITS.places) throw fail("too-many-places", `אפשר לייבא עד ${LIMITS.places} מקומות בבת אחת, ובקובץ יש ${places}. פצלו אותו לשני קבצים.`);

  return {
    title: str(parsed.title).slice(0, 80),
    destination: str(parsed.destination).slice(0, 80),
    startDate: dated ? days[0].date : null,
    days: outDays, unassigned: unassigned.map(publish), leftovers, structural,
  };
};

module.exports = { LIMITS, normalizeGrid, buildDraft, colLetter, coordsFromText };
