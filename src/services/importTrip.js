/* ══════════════════════════════════════════════════════════════
   importTrip — client side of the spreadsheet import.

   parseTrip(sheets)  → draft to show the user (no billed lookups)
   locatePlaces(draft)→ same draft with each place located on the map
   draftToTrip(draft) → createNewTrip() settings

   The CRA dev server has no /api, so on localhost (only) both calls
   fall back to a local reader for the editor's own CSV export format.
   ══════════════════════════════════════════════════════════════ */

import { supabase, isSupabaseEnabled } from "../lib/supabase";

const isLocalhost = () => /^(localhost|127\.|0\.0\.0\.0)/.test(window.location.hostname);

const authToken = async () => {
  if (!isSupabaseEnabled()) return null;
  try { const { data } = await supabase.auth.getSession(); return data?.session?.access_token || null; }
  catch { return null; }
};

const GENERIC = "הייבוא לא הצליח. נסו שוב בעוד רגע.";
/* Server messages shown as-is: each tells the user what to do. */
const USER_CODES = new Set([
  "auth-required", "weekly-limit", "too-large", "empty-sheet", "too-many-days", "too-many-places", "no-places",
  "places-unavailable",
]);

const post = async (body, localFallback) => {
  const token = await authToken();
  let res;
  try {
    res = await fetch("/api/import-trip", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  } catch {
    if (isLocalhost()) return localFallback();
    throw Object.assign(new Error("החיבור לשרת נכשל. בדקו את הרשת ונסו שוב."), { code: "network" });
  }
  if (!(res.headers.get("content-type") || "").includes("application/json")) {
    if (isLocalhost()) return localFallback();
    throw Object.assign(new Error(GENERIC), { code: `http_${res.status}` });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const code = data?.error || `http_${res.status}`;
    throw Object.assign(new Error(USER_CODES.has(code) && data.message ? data.message : GENERIC), { code });
  }
  return data;
};

export const parseTrip = (sheets) => post({ action: "parse", sheets }, () => localDraft(sheets));

export const allItems = (draft) => draft.days.flatMap((d) => d.items);
const hasCoords = (it) => Number.isFinite(it.lat) && Number.isFinite(it.lng);
const needsLookup = (it) => it.kind === "place" && !hasCoords(it);
export const isMissing = needsLookup;

export const locatePlaces = async (draft) => {
  const wanted = draft.days.flatMap((d) => d.items.filter(needsLookup).map((it) => ({ id: it.id, name: it.query || it.name, city: it.city || d.city })));
  if (!wanted.length) return draft;
  const items = wanted.map(({ name, city }) => ({ name, city }));
  const { places } = await post({ action: "resolve", destination: draft.destination, items }, () => localPlaces(items));
  const byId = new Map(wanted.map((w, i) => [w.id, places[i]]));
  return {
    ...draft,
    days: draft.days.map((d) => ({ ...d, items: d.items.map((it) => (byId.get(it.id) ? withPlace(it, byId.get(it.id)) : it)) })),
  };
};

/* Attach a located place. The user's own name for the stop always stays. */
export const withPlace = (it, p) => ({
  ...it, lat: p.lat, lng: p.lng, place_id: p.place_id || undefined, address: p.address || undefined,
  rating: p.rating ?? undefined, photoName: p.photo_name || undefined, foundName: p.name,
});

const TRANSIT_TYPE = { flight: "flight", train: "train", bus: "bus", ferry: "ferry", car: "drive" };

const toStop = (it) => {
  if (TRANSIT_TYPE[it.kind]) {
    return {
      _transit: true, transitType: TRANSIT_TYPE[it.kind], name: it.name, nameHe: it.name,
      from: it.from || "", to: it.to || "", departTime: it.time || "", arriveTime: it.endTime || "",
      refId: "", note: it.note || undefined,
    };
  }
  // Stops have no time field in the editor, so the hour leads the note.
  const time = [it.time, it.endTime].filter(Boolean).join("–");
  return {
    name: it.name, nameHe: it.name, category: it.category,
    rating: it.rating > 0 ? `${(it.rating * 2).toFixed(1)}/10` : undefined,
    coordinates: hasCoords(it) ? { lat: it.lat, lng: it.lng } : undefined,
    place_id: it.place_id, address: it.address, photoName: it.photoName,
    note: [time, it.note].filter(Boolean).join(" · ") || undefined,
  };
};

export const draftToTrip = (draft) => {
  const seedDays = draft.days.map((d, i) => {
    const attractions = d.items.map(toStop);
    return {
      day: i + 1, city: d.city || draft.destination, cityHe: d.cityLocal || d.city || draft.destination,
      coordinates: attractions.find((a) => a.coordinates)?.coordinates, attractions,
    };
  });
  const title = draft.title.trim() || "הטיול שלי";
  return {
    source: "import", title, destination: draft.destination || title, destinationHe: draft.destination || title,
    days: seedDays.length, meta: `${seedDays.length} ימים · יובא מאקסל`,
    startDate: draft.startDate || null, seedDays,
  };
};

/* ── localhost only ─────────────────────────────────────────── */

const localDraft = (sheets) => {
  const rows = sheets[0].rows;
  const head = rows[0] || [];
  const at = (...names) => head.findIndex((h) => names.includes(h));
  const c = { day: at("יום"), date: at("תאריך"), city: at("עיר"), name: at("שם המקום", "מקום"), cat: at("סוג"), note: at("הערות"), time: at("שעה") };
  if (c.name === -1) throw Object.assign(new Error("בסביבת פיתוח נתמך רק גיליון עם עמודות: יום, עיר, מקום, הערות."), { code: "no-places" });
  const days = [], unassigned = [], leftovers = [];
  rows.slice(1).forEach((r, i) => {
    const get = (k) => (c[k] === -1 ? "" : r[c[k]] || "");
    if (!r.some(Boolean)) return;
    const key = get("day") || get("date");
    const item = { id: `i${i}`, name: get("name"), query: get("name"), city: get("city"), kind: "place", category: get("cat") || "אטרקציה", time: get("time"), endTime: "", from: "", to: "", note: get("note") };
    if (!item.name) { leftovers.push({ id: `l${i}`, sheet: sheets[0].name, text: r.filter(Boolean).join(" · ") }); return; }
    if (!key) { unassigned.push(item); return; }
    let day = days.find((d) => d.key === key);
    if (!day) { day = { key, city: get("city"), cityLocal: get("city"), items: [] }; days.push(day); }
    day.items.push(item);
  });
  return {
    title: sheets[0].name, destination: "Japan", startDate: null, days, unassigned, leftovers,
    structural: [{ id: "h", sheet: sheets[0].name, text: head.filter(Boolean).join(" · ") }],
  };
};

const localPlaces = (items) => ({
  places: items.map((it, i) => (i % 6 === 5 ? null : {
    name: it.name, place_id: `local-${i}`, address: "", lat: 35.68 + (i % 7) * 0.008, lng: 139.72 + (i % 5) * 0.011, rating: null, photo_name: null,
  })),
});
