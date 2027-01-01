/* Pure edits on an import draft ({ days, unassigned, leftovers, … }). */

const mapItems = (draft, fn) => ({
  ...draft,
  days: draft.days.map((d) => ({ ...d, items: fn(d.items) })),
  unassigned: fn(draft.unassigned),
});

export const patchItem = (draft, id, patch) =>
  mapItems(draft, (items) => items.map((it) => (it.id === id ? { ...it, ...patch } : it)));

export const removeItem = (draft, id) => mapItems(draft, (items) => items.filter((it) => it.id !== id));

/* A renamed stop is looked up by its new name; its old location no longer holds. */
export const renameItem = (draft, id, name) =>
  patchItem(draft, id, { name, query: name, lat: undefined, lng: undefined });

export const shiftItem = (draft, id, delta) => mapItems(draft, (items) => {
  const i = items.findIndex((it) => it.id === id);
  const j = i + delta;
  if (i === -1 || j < 0 || j >= items.length) return items;
  const next = items.slice();
  [next[i], next[j]] = [next[j], next[i]];
  return next;
});

const append = (draft, dayIndex, items) => ({
  ...draft,
  days: draft.days.map((d, i) => (i === dayIndex ? { ...d, items: [...d.items, ...items] } : d)),
});

export const moveToDay = (draft, id, dayIndex) => {
  const item = [...draft.days.flatMap((d) => d.items), ...draft.unassigned].find((it) => it.id === id);
  return item && draft.days[dayIndex] ? append(removeItem(draft, id), dayIndex, [item]) : draft;
};

export const leftoverToDay = (draft, id, dayIndex) => {
  const row = draft.leftovers.find((l) => l.id === id);
  if (!row || !draft.days[dayIndex]) return draft;
  const name = row.text.slice(0, 120);
  const item = {
    id: `l-${id}`, name, query: name, kind: "place", category: "אטרקציה",
    time: "", endTime: "", from: "", to: "", note: row.text.length > 120 ? row.text : "",
  };
  return append({ ...draft, leftovers: draft.leftovers.filter((l) => l.id !== id) }, dayIndex, [item]);
};

export const addDay = (draft) => {
  const last = draft.days[draft.days.length - 1];
  return { ...draft, days: [...draft.days, { city: last?.city || "", cityLocal: last?.cityLocal || "", items: [] }] };
};
