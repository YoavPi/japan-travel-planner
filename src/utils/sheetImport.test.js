import fs from "fs";
import path from "path";
import { TextDecoder as NodeTextDecoder } from "util";
import { cellToText, decodeCsv, parseCsv, readSheetFile, MAX_FILE_BYTES } from "./sheetImport";

beforeAll(() => { if (!global.TextDecoder) global.TextDecoder = NodeTextDecoder; });

const fakeFile = (name, bytes, size) => ({
  name, size: size ?? bytes.length,
  arrayBuffer: async () => Uint8Array.from(bytes).buffer,
});
const fixture = (name) => fakeFile(name, fs.readFileSync(path.join(__dirname, "__fixtures__", name)));

test("reads Hebrew text, dates and times from a real xlsx", async () => {
  const [sheet] = await readSheetFile(fixture("simple.xlsx"));
  expect(sheet.name).toBe("מסלול");
  expect(sheet.rows[1]).toEqual(["2027-03-12", "טוקיו", "Senso-ji", "09:00", "להגיע מוקדם"]);
});

test("reads every tab and keeps merged and multi-line cells in place", async () => {
  const sheets = await readSheetFile(fixture("merged.xlsx"));
  expect(sheets.map((s) => s.name)).toEqual(["טוקיו", "קיוטו"]);
  expect(sheets[0].rows[2].slice(0, 2)).toEqual(["יום 1", "Senso-ji\nUeno Park\nAkihabara"]);
  expect(sheets[0].rows[3][0]).toBe("");
});

test("cellToText keeps date-time cells and rounds float noise", () => {
  expect(cellToText(new Date(Date.UTC(2027, 2, 5, 14, 30)))).toBe("2027-03-05 14:30");
  expect(cellToText(0.1 + 0.2)).toBe("0.3");
  expect(cellToText(null)).toBe("");
});

test("CSV: quotes, line breaks inside cells, BOM and semicolons", () => {
  expect(parseCsv('\uFEFFיום,מקום\r\n1,"A, ""B""\nC"\r\n')).toEqual([["יום", "מקום"], ["1", 'A, "B"\nC']]);
  expect(parseCsv("a;b\n1;2")).toEqual([["a", "b"], ["1", "2"]]);
});

test("CSV saved by Hebrew Windows Excel decodes correctly", () => {
  const bytes = Uint8Array.from([0xe9, 0xe5, 0xed]); // "יום" in windows-1255
  expect(decodeCsv(bytes)).toBe("יום");
});

test.each([
  ["trip.xls", "old-xls"], ["trip.pdf", "bad-type"], ["trip.xlsx", "unreadable"], ["trip.csv", "empty-sheet"],
])("%s is refused with %s", async (name, code) => {
  await expect(readSheetFile(fakeFile(name, name.endsWith("csv") ? [] : [1, 2, 3]))).rejects.toMatchObject({ code });
});

test("files over the limit are refused before being read", async () => {
  await expect(readSheetFile(fakeFile("a.xlsx", [1], MAX_FILE_BYTES + 1))).rejects.toMatchObject({ code: "too-large" });
});

test("links hidden behind cell text are kept", async () => {
  const [sheet] = await readSheetFile(fixture("links.xlsx"));
  expect(sheet.rows[1]).toEqual(["Senso-ji", "מפה https://www.google.com/maps/place/X/@35.7148,139.7967,17z"]);
  expect(sheet.rows[2][0]).toBe("teamLab https://example.com/booking?a=1&b=2");
});
