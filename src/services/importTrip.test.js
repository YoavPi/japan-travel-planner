import { draftToTrip, locatePlaces } from "./importTrip";

jest.mock("../lib/supabase", () => ({ supabase: null, isSupabaseEnabled: () => false }));

const item = (id, extra = {}) => ({ id, name: id, query: id, kind: "place", category: "אטרקציה", time: "", endTime: "", from: "", to: "", note: "", ...extra });
const draft = (...days) => ({ title: "יפן", destination: "Japan", startDate: "2027-03-12", days });
const day = (...items) => ({ city: "Tokyo", cityLocal: "טוקיו", items });
const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, json: async () => body });

afterEach(() => { delete global.fetch; });

test("located places attach by position; misses and the user's own names survive", async () => {
  global.fetch = jest.fn(async () => json({ places: [{ name: "Google name", lat: 1, lng: 2, place_id: "p" }, null] }));
  const out = await locatePlaces(draft(day(item("a"), item("linked", { lat: 5, lng: 6 }), item("b"), item("train", { kind: "train" }))));
  const sent = JSON.parse(global.fetch.mock.calls[0][1].body);
  expect(sent.items.map((i) => i.name)).toEqual(["a", "b"]);
  expect(out.days[0].items.map((i) => [i.name, i.lat])).toEqual([["a", 1], ["linked", 5], ["b", undefined], ["train", undefined]]);
});

test("nothing to look up makes no request", async () => {
  global.fetch = jest.fn();
  await locatePlaces(draft(day(item("a", { lat: 1, lng: 2 }))));
  expect(global.fetch).not.toHaveBeenCalled();
});

test("raw server errors never reach the user, written-for-user ones do", async () => {
  global.fetch = async () => json({ error: "import-failed", message: "stack" }, 502);
  await expect(locatePlaces(draft(day(item("a"))))).rejects.toThrow("הייבוא לא הצליח");
  global.fetch = async () => json({ error: "weekly-limit", message: "מכסה" }, 429);
  await expect(locatePlaces(draft(day(item("a"))))).rejects.toThrow("מכסה");
});

test("draftToTrip keeps order, empty days and unlocated stops, and puts the hour in the note", () => {
  const trip = draftToTrip(draft(
    day(item("a", { time: "09:00", note: "מוקדם", lat: 1, lng: 2 }), item("b")), day(),
    day(item("JL 1", { kind: "flight", from: "TLV", to: "HND", time: "10:00", endTime: "20:00" }), item("taxi", { kind: "car" })),
  ));
  expect(trip).toMatchObject({ source: "import", startDate: "2027-03-12", days: 3 });
  expect(trip.seedDays.map((d) => d.attractions.length)).toEqual([2, 0, 2]);
  expect(trip.seedDays[0].attractions[0].note).toBe("09:00 · מוקדם");
  expect(trip.seedDays[0].attractions[1].coordinates).toBeUndefined();
  expect(trip.seedDays[2].attractions[0]).toMatchObject({ _transit: true, transitType: "flight", departTime: "10:00", arriveTime: "20:00" });
  expect(trip.seedDays[2].attractions[1].transitType).toBe("drive");
});

test("a stop is looked up in its own city, not the day's", async () => {
  global.fetch = jest.fn(async () => json({ places: [null, null] }));
  await locatePlaces(draft(day(item("a"), item("b", { city: "Kyoto" }))));
  expect(JSON.parse(global.fetch.mock.calls[0][1].body).items.map((i) => i.city)).toEqual(["Tokyo", "Kyoto"]);
});
