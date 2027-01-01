import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ImportTripModal from "./ImportTripModal";
import tripService from "../services/tripService";
import { readSheetFile } from "../utils/sheetImport";

jest.mock("../lib/supabase", () => ({ supabase: null, isSupabaseEnabled: () => false }));
jest.mock("../utils/sheetImport", () => ({ ...jest.requireActual("../utils/sheetImport"), readSheetFile: jest.fn() }));

const item = (id, name) => ({ id, name, query: name, kind: "place", category: "אטרקציה", time: "", endTime: "", from: "", to: "", note: "" });
const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => "application/json" }, json: async () => body });

let calls;
const server = (parse, places) => {
  calls = [];
  global.fetch = async (_, o) => {
    const body = JSON.parse(o.body); calls.push(body.action);
    return body.action === "parse" ? parse : json({ places });
  };
};
const upload = () => {
  readSheetFile.mockResolvedValue([{ name: "a", rows: [["x"]] }]);
  render(<MemoryRouter><ImportTripModal onClose={() => {}} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText("בחירת קובץ"), { target: { files: [{ name: "a.xlsx" }] } });
};

test("nothing is located or saved until approval, and undecided places block it", async () => {
  const create = jest.spyOn(tripService, "createNewTrip").mockResolvedValue({ id: "t1" });
  server(json({
    title: "יפן", destination: "Japan", startDate: null, structural: [], leftovers: [{ id: "l1", sheet: "a", text: "שורה עלומה" }],
    days: [{ city: "Tokyo", cityLocal: "טוקיו", items: [item("i1", "Senso-ji")] }], unassigned: [item("i2", "teamLab")],
  }), [{ name: "Sensō-ji", lat: 1, lng: 2, place_id: "p" }, null]);
  upload();

  const build = await screen.findByRole("button", { name: "כן, בנו את המסלול" });
  expect(screen.getByText("שורה עלומה")).toBeInTheDocument();
  expect(build).toBeDisabled();
  expect(calls).toEqual(["parse"]);

  fireEvent.change(screen.getByLabelText("יום עבור teamLab"), { target: { value: "0" } });
  expect(build).toBeEnabled();
  fireEvent.click(build);

  expect(await screen.findByText("איתרנו 1 מתוך 2 מקומות.")).toBeInTheDocument();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "פתיחת המסלול" }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(create.mock.calls[0][0].seedDays[0].attractions.map((a) => a.name)).toEqual(["Senso-ji", "teamLab"]);
});

test("a failed read returns to the upload step with the reason", async () => {
  server(json({ error: "too-many-days", message: "יותר מדי ימים" }, 422));
  upload();
  expect(await screen.findByRole("alert")).toHaveTextContent("יותר מדי ימים");
  expect(screen.getByRole("button", { name: /בחירת קובץ/ })).toBeInTheDocument();
});

test("leaving a draft needs the explicit exit button, and approving cancels the question", async () => {
  server(json({ title: "יפן", destination: "Japan", startDate: null, structural: [], leftovers: [], unassigned: [],
    days: [{ city: "Tokyo", cityLocal: "", items: [item("i1", "Senso-ji")] }] }), [null]);
  readSheetFile.mockResolvedValue([{ name: "a", rows: [["x"]] }]);
  const onClose = jest.fn();
  render(<MemoryRouter><ImportTripModal onClose={onClose} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText("בחירת קובץ"), { target: { files: [{ name: "a.xlsx" }] } });
  const build = await screen.findByRole("button", { name: "כן, בנו את המסלול" });

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("button", { name: "יציאה" })).toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "יציאה" })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "סגירה" }));
  fireEvent.click(build);
  expect(screen.queryByRole("button", { name: "יציאה" })).toBeNull();
  await screen.findByText("איתרנו 0 מתוך 1 מקומות.");
  expect(screen.queryByRole("button", { name: "יציאה" })).toBeNull();
});

test("removing a row keeps keyboard focus inside the dialog", async () => {
  server(json({ title: "יפן", destination: "Japan", startDate: null, structural: [], leftovers: [], unassigned: [item("u1", "Ghibli Museum")],
    days: [{ city: "Tokyo", cityLocal: "", items: [item("i1", "Senso-ji")] }] }), []);
  readSheetFile.mockResolvedValue([{ name: "a", rows: [["x"]] }]);
  render(<MemoryRouter><ImportTripModal onClose={() => {}} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText("בחירת קובץ"), { target: { files: [{ name: "a.xlsx" }] } });
  const remove = await screen.findByRole("button", { name: "הסרת Ghibli Museum" });
  remove.focus();
  fireEvent.click(remove);
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement);
});
