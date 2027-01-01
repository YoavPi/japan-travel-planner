/* ══════════════════════════════════════════════════════════════
   sheetImport — reads a trip spreadsheet in the browser into plain
   text cells: [{ name, rows: [[string]] }]. Row positions are kept,
   so a cell can always be traced back to the user's file.
   ══════════════════════════════════════════════════════════════ */

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ACCEPT = ".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv";

const fail = (code, message) => Object.assign(new Error(message), { code });
const pad = (n) => String(n).padStart(2, "0");

/* Spreadsheet dates are timezone-less and arrive as UTC. A time-only cell is
   stored as a fraction of day zero (1899/1900). */
export const cellToText = (v) => {
  if (v == null) return "";
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return "";
    const time = `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
    if (v.getUTCFullYear() <= 1900) return time;
    const date = `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
    return time === "00:00" ? date : `${date} ${time}`;
  }
  if (typeof v === "number") return String(Number(v.toFixed(6)));
  return String(v).trim();
};

/* Hebrew Excel on Windows saves plain CSV as windows-1255, not UTF-8. */
export const decodeCsv = (buffer) => {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { return new TextDecoder("windows-1255").decode(buffer); }
};

export const parseCsv = (input) => {
  const text = input.replace(/^\uFEFF/, "");
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = [",", ";", "\t"].reduce((a, b) => (firstLine.split(b).length > firstLine.split(a).length ? b : a));
  const rows = [];
  let row = [], cell = "", quoted = false;
  const endCell = () => { row.push(cell.trim()); cell = ""; };
  const endRow = () => { endCell(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !cell.trim()) { quoted = true; cell = ""; }
    else if (ch === delim) endCell();
    else if (ch === "\n") endRow();
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) endRow();
  return rows;
};

/* Cell hyperlinks, which the reader ignores: { sheetName: { "B2": url } }. */
const readLinks = async (buffer) => {
  const { unzipSync, strFromU8 } = await import("fflate");
  const files = unzipSync(new Uint8Array(buffer), { filter: (f) => /workbook\.xml|worksheets\/[^/]+\.xml$|worksheets\/_rels\//.test(f.name) });
  const xml = (path) => (files[path] ? new DOMParser().parseFromString(strFromU8(files[path]), "application/xml") : null);
  const all = (doc, tag) => (doc ? [...doc.getElementsByTagNameNS("*", tag)] : []);
  const relId = (el) => [...el.attributes].find((a) => a.localName === "id" && a.name !== "id")?.value;
  const targets = (path) => Object.fromEntries(all(xml(path), "Relationship").map((r) => [r.getAttribute("Id"), r.getAttribute("Target")]));

  const sheetPaths = targets("xl/_rels/workbook.xml.rels");
  const out = {};
  all(xml("xl/workbook.xml"), "sheet").forEach((sheet) => {
    const target = sheetPaths[relId(sheet)];
    if (!target) return;
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const urls = targets(path.replace(/([^/]+)$/, "_rels/$1.rels"));
    const links = {};
    all(xml(path), "hyperlink").forEach((h) => {
      const url = urls[relId(h)];
      if (/^https?:/i.test(url || "")) links[h.getAttribute("ref").split(":")[0]] = url;
    });
    out[sheet.getAttribute("name")] = links;
  });
  return out;
};

const addLinks = (rows, links = {}) => Object.entries(links).forEach(([ref, url]) => {
  const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(ref) || [];
  if (!letters) return;
  const col = [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const cells = rows[row - 1];
  if (cells && cells[col] && !cells[col].includes(url)) cells[col] += ` ${url}`;
});

export const readSheetFile = async (file) => {
  const ext = (/\.([a-z0-9]+)$/i.exec(file?.name || "") || [])[1]?.toLowerCase();
  if (ext === "xls") throw fail("old-xls", "זה קובץ Excel בפורמט ישן. פתחו אותו, בחרו \"שמירה בשם\" ושמרו כ-xlsx.");
  if (ext !== "xlsx" && ext !== "csv") throw fail("bad-type", "אפשר לייבא קובצי Excel (‎.xlsx) או CSV.");
  if (file.size > MAX_FILE_BYTES) throw fail("too-large", "הקובץ גדול מ-5MB. הסירו תמונות או גיליונות מיותרים ונסו שוב.");

  let sheets;
  try {
    const buffer = await file.arrayBuffer();
    if (ext === "csv") {
      sheets = [{ name: file.name.replace(/\.csv$/i, ""), rows: parseCsv(decodeCsv(buffer)) }];
    } else {
      // The single-thread build: no blob workers, so it runs under our CSP.
      const { default: readXlsx } = await import("read-excel-file/universal-single-thread");
      sheets = (await readXlsx(buffer)).map((s) => ({ name: s.sheet, rows: s.data.map((r) => r.map(cellToText)) }));
      const links = await readLinks(buffer);
      sheets.forEach((s) => addLinks(s.rows, links[s.name]));
    }
  } catch {
    throw fail("unreadable", "לא הצלחנו לפתוח את הקובץ. ודאו שהוא לא פגום או מוגן בסיסמה.");
  }
  if (!sheets.some((s) => s.rows.some((r) => r.some(Boolean)))) throw fail("empty-sheet", "הקובץ ריק.");
  return sheets;
};
