import { addDay, leftoverToDay, moveToDay, removeItem, renameItem, shiftItem } from "./importDraft";

const it = (id) => ({ id, name: id, lat: 1, lng: 2 });
const draft = { days: [{ city: "A", items: [it("a"), it("b")] }, { city: "B", items: [] }], unassigned: [it("u")], leftovers: [{ id: "x", text: "שורה" }] };
const ids = (d) => d.days.map((x) => x.items.map((i) => i.id));

test("move, reorder and remove never duplicate or lose other stops", () => {
  expect(ids(moveToDay(draft, "u", 1))).toEqual([["a", "b"], ["u"]]);
  expect(moveToDay(draft, "u", 1).unassigned).toEqual([]);
  expect(ids(shiftItem(draft, "b", -1))).toEqual([["b", "a"], []]);
  expect(ids(shiftItem(draft, "a", -1))).toEqual([["a", "b"], []]);
  expect(ids(removeItem(draft, "a"))).toEqual([["b"], []]);
  expect(moveToDay(draft, "a", 9)).toBe(draft);
});

test("renaming drops the old location", () => {
  expect(renameItem(draft, "a", "חדש").days[0].items[0]).toMatchObject({ name: "חדש", query: "חדש", lat: undefined });
});

test("a leftover row becomes a stop and leaves the list", () => {
  const out = leftoverToDay(draft, "x", 0);
  expect(out.days[0].items[2].name).toBe("שורה");
  expect(out.leftovers).toEqual([]);
});

test("addDay works on a draft with no days", () => {
  expect(addDay({ ...draft, days: [] }).days).toHaveLength(1);
});
