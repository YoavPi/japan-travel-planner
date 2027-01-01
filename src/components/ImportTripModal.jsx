import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import tripService from "../services/tripService";
import { parseTrip, locatePlaces, draftToTrip, withPlace, allItems, isMissing } from "../services/importTrip";
import { textSearch } from "../services/googlePlaces";
import { readSheetFile, ACCEPT } from "../utils/sheetImport";
import { addDay, leftoverToDay, moveToDay, patchItem, removeItem, renameItem, shiftItem } from "../utils/importDraft";
import { pillDateLabel } from "../utils/tripDates";
import { paletteFor } from "../utils/theme";
import { track } from "../analytics/posthog";
import Icon from "./Icon";

/* ══════════════════════════════════════════════════════════════
   ImportTripModal — turn a trip planned in Excel into a map.
   upload → reading → review ("זה מה שבניתם?") → locating → summary.
   Nothing is located (a billed step) or saved before the user
   approves the review.
   ══════════════════════════════════════════════════════════════ */

const PRIMARY = "#C0392B"; // white text on the lighter accent is below AA
const TRANSIT_ICON = { flight: "plane", train: "train", bus: "bus", ferry: "ferry", car: "car" };
const FOCUSABLE = "button:not([disabled]), input:not([disabled]), select, summary, [tabindex='0']";

const TITLES = {
  upload: "ייבוא טיול מאקסל", reading: "קוראים את הגיליון…", review: "זה מה שבניתם?",
  locating: "מאתרים את המקומות במפה…", summary: "המסלול מוכן",
};

const ImportTripModal = ({ onClose, dark = false }) => {
  const navigate = useNavigate();
  const P = paletteFor(dark);
  const [phase, setPhase] = useState("upload");
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [openDays, setOpenDays] = useState(() => new Set([0]));
  const [editing, setEditing] = useState(null);   // item id
  const [confirmExit, setConfirmExit] = useState(false);
  const fileRef = useRef(null);
  const panelRef = useRef(null);
  const headingRef = useRef(null);
  const alive = useRef(true);

  const working = phase === "reading" || phase === "locating" || saving;
  const requestClose = () => {
    if (working) return;
    // Discarding a reviewed draft takes the explicit "יציאה" button.
    if (draft) setConfirmExit(true); else onClose();
  };
  const escapeRef = useRef(null);
  escapeRef.current = () => (confirmExit ? setConfirmExit(false) : requestClose());

  useEffect(() => {
    alive.current = true;
    const before = document.activeElement;
    const onKey = (e) => {
      if (e.key === "Escape") { escapeRef.current(); return; }
      if (e.key !== "Tab" || !panelRef.current) return;
      const nodes = [...panelRef.current.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null);
      if (!nodes.length) return;
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (!panelRef.current.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && (document.activeElement === first || document.activeElement === headingRef.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      alive.current = false;
      document.removeEventListener("keydown", onKey);
      if (before && before.focus) before.focus();
    };
  }, []);

  /* Each step replaces the screen — move focus to its title so it is announced. */
  useEffect(() => {
    headingRef.current?.focus();
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }, [phase]);

  /* Removing or assigning a row unmounts the control that had focus; without
     this a keyboard user is dropped to the top of the page. */
  useEffect(() => {
    if (document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true });
  }, [draft]);

  const onFile = async (file) => {
    if (!file) return;
    setError(""); setPhase("reading");
    try {
      const sheets = await readSheetFile(file);
      track("import_started", { sheets: sheets.length });
      const next = await parseTrip(sheets);
      if (!alive.current) return;
      track("import_parsed", {
        days: next.days.length, places: allItems(next).length,
        unassigned: next.unassigned.length, leftovers: next.leftovers.length,
      });
      setDraft(next); setOpenDays(new Set([0])); setPhase("review");
    } catch (e) {
      track("import_failed", { stage: "parse", reason: e.code || "error" });
      if (!alive.current) return;
      setError(e.code ? e.message : "הייבוא לא הצליח. נסו שוב בעוד רגע."); setPhase("upload");
    }
  };

  const approve = async () => {
    setError(""); setEditing(null); setConfirmExit(false); setPhase("locating");
    try {
      const next = await locatePlaces(draft);
      if (!alive.current) return;
      setDraft(next); setPhase("summary");
    } catch (e) {
      track("import_failed", { stage: "locate", reason: e.code || "error" });
      if (!alive.current) return;
      setError(e.code ? e.message : "איתור המקומות לא הצליח. נסו שוב בעוד רגע."); setPhase("review");
    }
  };

  const openTrip = async () => {
    setSaving(true); setError(""); setConfirmExit(false);
    try {
      const trip = await tripService.createNewTrip(draftToTrip(draft));
      const items = allItems(draft);
      track("import_completed", { days: draft.days.length, places: items.length, missing: items.filter(isMissing).length });
      onClose();
      navigate(`/map/edit/${trip.id}`);
    } catch (e) {
      console.warn("[import] save failed:", e?.message || e);
      if (alive.current) { setError("שמירת המסלול לא הצליחה. נסו שוב."); setSaving(false); }
    }
  };

  /* ── shared styles ── */
  const primary = (off) => ({
    width: "100%", minHeight: 50, borderRadius: 999, border: "none", fontFamily: "inherit", fontSize: 15, fontWeight: 800,
    background: off ? P.surface2 : PRIMARY, color: off ? P.ink3 : "#fff", cursor: off ? "not-allowed" : "pointer",
  });
  const secondary = {
    minHeight: 44, padding: "0 16px", borderRadius: 999, border: `1px solid ${P.line}`, background: P.panel, color: P.ink,
    fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, cursor: "pointer",
  };
  const iconBtn = (off) => ({
    width: 44, height: 44, flexShrink: 0, borderRadius: 12, border: "none", background: "transparent", color: off ? P.ink4 : P.ink2,
    display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: off ? "default" : "pointer",
  });
  const field = {
    minHeight: 44, boxSizing: "border-box", padding: "0 12px", borderRadius: 12, border: `1px solid ${P.ink3}`, background: P.panel,
    color: P.ink, fontFamily: "inherit", fontSize: 16, colorScheme: dark ? "dark" : "light",
  };
  const caption = { fontSize: 12.5, color: P.ink3, lineHeight: 1.5 };
  const box = { border: `1px solid ${P.line}`, borderRadius: 16, marginBlockStart: 12, overflow: "hidden" };

  const dayName = (i) => {
    const date = draft.startDate ? pillDateLabel(draft.startDate, i + 1) : "";
    return [`יום ${i + 1}`, date, draft.days[i].cityLocal || draft.days[i].city].filter(Boolean).join(" · ");
  };
  const daySelect = ({ label, value = "", onPick }) => (
    <select aria-label={label} value={value} style={{ ...field, flex: "1 1 110px", minWidth: 0, maxWidth: 220 }}
      onChange={(e) => { if (e.target.value !== "") onPick(Number(e.target.value)); }}>
      {value === "" && <option value="">לאיזה יום?</option>}
      {draft.days.map((_, i) => <option key={i} value={i}>{dayName(i)}</option>)}
    </select>
  );

  const itemRow = (it, di, ii, count) => {
    const open = editing === it.id;
    return (
      <li key={it.id} style={{ borderBlockStart: `1px solid ${P.line}`, paddingBlock: 4, paddingInline: "14px 6px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span aria-hidden style={{ minWidth: 20, color: P.ink3, fontSize: 12.5, fontWeight: 700, fontVariantNumeric: "tabular-nums", display: "inline-flex" }}>
            {TRANSIT_ICON[it.kind] ? <Icon name={TRANSIT_ICON[it.kind]} size={16} /> : ii + 1}
          </span>
          <div style={{ flex: 1, minWidth: 0, paddingBlock: 8 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: P.ink, overflowWrap: "anywhere" }}><bdi>{it.name}</bdi></div>
            {(it.time || it.note) && (
              <div style={{ ...caption, overflowWrap: "anywhere" }}><bdi>{[it.time, it.note].filter(Boolean).join(" · ")}</bdi></div>
            )}
          </div>
          <button onClick={() => setEditing(open ? null : it.id)} aria-expanded={open} aria-label={`עריכת ${it.name}`} style={iconBtn()}>
            <Icon name={open ? "check" : "edit"} size={17} />
          </button>
        </div>
        {open && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "4px 0 12px" }}>
            <input aria-label="שם המקום" defaultValue={it.name} maxLength={120} dir="auto" style={{ ...field, flex: "1 1 100%" }}
              onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
              onBlur={(e) => {
                const name = e.target.value.trim();
                if (name && name !== it.name) setDraft((d) => renameItem(d, it.id, name));
              }} />
            {daySelect({ label: `העברת ${it.name} ליום אחר`, value: di, onPick: (to) => { setDraft((d) => moveToDay(d, it.id, to)); setOpenDays((s) => new Set(s).add(to)); } })}
            <button onClick={() => setDraft((d) => shiftItem(d, it.id, -1))} disabled={ii === 0} aria-label="הזזה למעלה" style={iconBtn(ii === 0)}>
              <Icon name="chevronDown" size={18} style={{ transform: "rotate(180deg)" }} />
            </button>
            <button onClick={() => setDraft((d) => shiftItem(d, it.id, 1))} disabled={ii === count - 1} aria-label="הזזה למטה" style={iconBtn(ii === count - 1)}>
              <Icon name="chevronDown" size={18} />
            </button>
            <button onClick={() => { setEditing(null); setDraft((d) => removeItem(d, it.id)); }} aria-label={`הסרת ${it.name}`} style={{ ...iconBtn(), color: P.danger }}>
              <Icon name="trash" size={17} />
            </button>
          </div>
        )}
      </li>
    );
  };

  /* ── screens ── */
  const errorBox = error && (
    <div role="alert" style={{ marginBlockStart: 14, padding: "12px 14px", borderRadius: 12, border: `1px solid ${P.danger}`, color: P.danger, fontSize: 13.5, fontWeight: 700, lineHeight: 1.5 }}>{error}</div>
  );

  const uploadScreen = () => (
    <>
      <p style={{ ...caption, fontSize: 14, margin: "4px 0 16px" }}>העלו את הגיליון שתכננתם. נסדר אותו לימים ולמקומות, תאשרו שהכול נכון, ונבנה את המפה.</p>
      <input ref={fileRef} type="file" accept={ACCEPT} aria-label="בחירת קובץ" tabIndex={-1} style={{ display: "none" }}
        onChange={(e) => { const f = e.target.files[0]; e.target.value = ""; onFile(f); }} />
      <button onClick={() => fileRef.current.click()}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); onFile(e.dataTransfer.files[0]); }}
        style={{
          width: "100%", minHeight: 170, borderRadius: 18, border: `2px dashed ${dragOver ? P.accent : P.ink4}`, background: P.surface, color: P.ink,
          fontFamily: "inherit", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8,
        }}>
        <Icon name="upload" size={28} color={P.accent} />
        <span style={{ fontSize: 16, fontWeight: 800 }}>בחירת קובץ</span>
        <span style={caption}>Excel (‎.xlsx) או CSV, עד 5MB</span>
      </button>
      {errorBox}
      <p style={{ ...caption, display: "flex", gap: 8, margin: "14px 0 0" }}>
        <Icon name="shield" size={16} style={{ marginBlockStart: 2 }} />
        <span>תוכן הגיליון נשלח לעיבוד ב-AI. הסירו ממנו קודם מספרי דרכון ופרטי תשלום.</span>
      </p>
    </>
  );

  const loadingScreen = () => (
    <div role="status" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14, padding: "36px 0 28px", textAlign: "center" }}>
      <span aria-hidden className="tp-spin" style={{ width: 34, height: 34, borderRadius: "50%", border: `3px solid ${P.line}`, borderBlockStartColor: P.accent }} />
      <span style={{ ...caption, fontSize: 14 }}>
        {phase === "reading" ? "מזהים ימים, מקומות והערות. בגיליון גדול זה יכול לקחת דקה או שתיים." : "מחפשים כל מקום ב-Google Maps. אל תסגרו את החלון."}
      </span>
    </div>
  );

  const reviewScreen = () => {
    const count = allItems(draft).length;
    const blocked = draft.unassigned.length > 0 || count === 0;
    return (
      <>
        <p style={{ ...caption, fontSize: 14, margin: "4px 0 14px" }}>{draft.days.length} ימים · {count} מקומות. עברו על הימים ותקנו מה שצריך.</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          <label style={{ ...caption, flex: "2 1 200px" }}>שם הטיול
            <input value={draft.title} maxLength={80} onChange={(e) => setDraft({ ...draft, title: e.target.value })} style={{ ...field, width: "100%", display: "block", marginBlockStart: 4 }} />
          </label>
          <label style={{ ...caption, flex: "1 1 150px" }}>תאריך התחלה
            <input type="date" value={draft.startDate || ""} onChange={(e) => setDraft({ ...draft, startDate: e.target.value || null })} style={{ ...field, width: "100%", display: "block", marginBlockStart: 4 }} />
          </label>
        </div>

        {draft.unassigned.length > 0 && (
          <section aria-label="מקומות בלי יום" style={{ ...box, borderColor: P.accent, padding: 14 }}>
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 800, color: P.ink }}>מקומות בלי יום ({draft.unassigned.length})</h3>
            <p style={{ ...caption, margin: "2px 0 8px" }}>בחרו יום לכל מקום, או הסירו אותו.</p>
            {draft.unassigned.map((it) => (
              <div key={it.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, paddingBlock: 6 }}>
                <span style={{ flex: "1 1 130px", fontSize: 14, fontWeight: 700, color: P.ink, overflowWrap: "anywhere" }}><bdi>{it.name}</bdi></span>
                {daySelect({ label: `יום עבור ${it.name}`, onPick: (to) => setDraft((d) => moveToDay(d, it.id, to)) })}
                <button onClick={() => setDraft((d) => removeItem(d, it.id))} aria-label={`הסרת ${it.name}`} style={{ ...iconBtn(), color: P.danger }}><Icon name="trash" size={17} /></button>
              </div>
            ))}
            {draft.unassigned.length > 1 && <button onClick={() => setDraft({ ...draft, unassigned: [] })} style={{ ...secondary, marginBlockStart: 6 }}>הסרת כולם</button>}
          </section>
        )}

        {draft.leftovers.length > 0 && (
          <section aria-label="שורות שלא נכנסו" style={{ ...box, padding: 14 }}>
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 800, color: P.ink }}>שורות שלא נכנסו למסלול ({draft.leftovers.length})</h3>
            <p style={{ ...caption, margin: "2px 0 8px" }}>לא היינו בטוחים מה הן. מה שלא תוסיפו ליום יישאר בחוץ.</p>
            {draft.leftovers.map((l) => (
              <div key={l.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, paddingBlock: 6 }}>
                <span style={{ flex: "1 1 170px", fontSize: 13.5, color: P.ink2, overflowWrap: "anywhere" }}><bdi>{l.text}</bdi></span>
                {daySelect({ label: `הוספת ${l.text} ליום`, onPick: (to) => setDraft((d) => leftoverToDay(d, l.id, to)) })}
              </div>
            ))}
          </section>
        )}

        {draft.days.map((d, di) => {
          const open = openDays.has(di);
          return (
            <section key={di} style={box}>
              <h3 style={{ margin: 0 }}>
                <button aria-expanded={open} onClick={() => setOpenDays((s) => { const n = new Set(s); if (open) n.delete(di); else n.add(di); return n; })}
                  style={{ width: "100%", minHeight: 50, padding: "0 14px", border: "none", background: P.surface, color: P.ink, fontFamily: "inherit", cursor: "pointer", display: "flex", alignItems: "center", gap: 10, textAlign: "start", outlineOffset: -3 }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 800 }}>{dayName(di)}</span>
                  <span style={caption}>{d.items.length ? `${d.items.length} מקומות` : "ריק"}</span>
                  <Icon name="chevronDown" size={16} style={{ transform: open ? "rotate(180deg)" : "none" }} />
                </button>
              </h3>
              {open && d.items.length > 0 && (
                <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>{d.items.map((it, ii) => itemRow(it, di, ii, d.items.length))}</ol>
              )}
              {open && !d.items.length && <p style={{ ...caption, margin: 0, padding: 14 }}>אין מקומות ביום הזה.</p>}
            </section>
          );
        })}
        {draft.days.length < 45 && (
          <button onClick={() => setDraft((d) => addDay(d))} style={{ ...secondary, marginBlockStart: 12 }}>הוספת יום</button>
        )}

        {draft.structural.length > 0 && (
          <details style={{ ...caption, marginBlockStart: 14 }}>
            <summary style={{ minHeight: 44, display: "flex", alignItems: "center", cursor: "pointer" }}>שורות שזיהינו ככותרות ({draft.structural.length})</summary>
            {draft.structural.map((l) => <div key={l.id} style={{ paddingBlock: 3, overflowWrap: "anywhere" }}><bdi>{l.text}</bdi></div>)}
          </details>
        )}

        <div style={{ position: "sticky", insetBlockEnd: -18, background: P.panel, paddingBlock: "12px 18px", marginBlock: "12px -18px", borderBlockStart: `1px solid ${P.line}` }}>
          {errorBox}
          {blocked && <p role="status" style={{ ...caption, margin: "0 0 8px", textAlign: "center" }}>{count === 0 && !draft.unassigned.length ? "אין מקומות במסלול." : "נשארו מקומות בלי יום."}</p>}
          <button onClick={approve} disabled={blocked} style={primary(blocked)}>כן, בנו את המסלול</button>
        </div>
      </>
    );
  };

  const summaryScreen = () => {
    const places = draft.days.flatMap((d) => d.items.filter((it) => it.kind === "place").map((it) => ({ ...it, city: it.city || d.city })));
    const missing = places.filter(isMissing);
    const found = places.filter((it) => it.foundName);
    return (
      <>
        <p role="status" style={{ ...caption, fontSize: 14, margin: "4px 0 0" }}>
          {missing.length ? `איתרנו ${places.length - missing.length} מתוך ${places.length} מקומות.` : `איתרנו את כל ${places.length} המקומות.`}
        </p>
        {missing.length > 0 && (
          <section aria-label="מקומות שלא אותרו" style={{ ...box, padding: 14 }}>
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 800, color: P.ink }}>לא אותרו במפה ({missing.length})</h3>
            <p style={{ ...caption, margin: "2px 0 8px" }}>אפשר לחפש בשם אחר. מה שתשאירו יופיע ברשימת היום, בלי סיכה על המפה.</p>
            {missing.map((it) => (
              <MissingPlace key={it.id} item={it} P={P} field={field} secondary={secondary} caption={caption}
                onPick={(p) => setDraft((d) => patchItem(d, it.id, withPlace(it, p)))} />
            ))}
          </section>
        )}
        {found.length > 0 && (
          <details style={{ ...box, padding: "0 14px" }}>
            <summary style={{ outlineOffset: -3, minHeight: 48, display: "flex", alignItems: "center", cursor: "pointer", fontSize: 14, fontWeight: 700, color: P.ink }}>לאן שייכנו כל מקום ({found.length})</summary>
            {found.map((it) => (
              <div key={it.id} style={{ display: "flex", alignItems: "center", gap: 8, paddingBlock: 4, borderBlockStart: `1px solid ${P.line}` }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                  <span style={{ display: "block", fontSize: 13.5, fontWeight: 700, color: P.ink }}><bdi>{it.name}</bdi></span>
                  <span style={{ ...caption, display: "block" }}><bdi>{it.foundName}</bdi></span>
                </span>
                <button onClick={() => setDraft((d) => patchItem(d, it.id, { lat: undefined, lng: undefined, place_id: undefined, address: undefined, rating: undefined, photoName: undefined, foundName: undefined }))}
                  aria-label={`${it.name}: זה לא המקום הנכון`} style={secondary}>לא נכון</button>
              </div>
            ))}
          </details>
        )}
        {errorBox}
        <button onClick={openTrip} disabled={saving} style={{ ...primary(saving), marginBlockStart: 18 }}>{saving ? "שומרים…" : "פתיחת המסלול"}</button>
      </>
    );
  };

  /* Portalled: inside the dashboard's stacking context the floating dock would
     cover the approve button on phones. */
  return createPortal(
    <div dir="rtl" className="ph-no-capture" onClick={(e) => { if (e.target === e.currentTarget && !draft) requestClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(8,10,14,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="tp-import-title" className="tp-pop"
        style={{ width: "100%", maxWidth: 560, maxHeight: "92vh", overflowY: "auto", colorScheme: dark ? "dark" : "light", boxSizing: "border-box", background: P.panel, color: P.ink, borderRadius: 22, border: `1px solid ${P.line}`, boxShadow: "0 30px 90px rgba(0,0,0,0.45)", padding: "18px 20px", fontFamily: "'Noto Sans Hebrew','Inter','Noto Sans JP',system-ui,sans-serif" }}>
        <div style={{ position: "sticky", insetBlockStart: -18, zIndex: 1, background: P.panel, marginBlockStart: -18, paddingBlockStart: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h2 id="tp-import-title" ref={headingRef} tabIndex={-1} style={{ margin: 0, fontSize: 20, fontWeight: 800, letterSpacing: "-0.014em", outline: "none" }}>{TITLES[phase]}</h2>
          {!working && <button onClick={requestClose} aria-label="סגירה" style={iconBtn()}><Icon name="x" size={17} strokeWidth={2.2} /></button>}
        </div>
        {confirmExit && !working && (
          <div role="alert" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 12, borderRadius: 14, background: P.surface, marginBlock: 8 }}>
            <span style={{ flex: "1 1 150px", fontSize: 13.5, fontWeight: 700 }}>לצאת? הייבוא לא יישמר.</span>
            <button onClick={onClose} style={{ ...secondary, color: P.danger }}>יציאה</button>
            <button onClick={() => setConfirmExit(false)} style={secondary}>להמשיך לערוך</button>
          </div>
        )}
        </div>
        {phase === "upload" && uploadScreen()}
        {(phase === "reading" || phase === "locating") && loadingScreen()}
        {phase === "review" && reviewScreen()}
        {phase === "summary" && summaryScreen()}
      </div>
    </div>,
    document.body
  );
};

/* One unlocated stop with a manual search (billed per press, so never on typing). */
const MissingPlace = ({ item, onPick, P, field, secondary, caption }) => {
  const [query, setQuery] = useState(item.name);
  const [results, setResults] = useState(null);
  const [busy, setBusy] = useState(false);
  const search = async (e) => {
    e.preventDefault();
    if (busy || query.trim().length < 2) return;
    setBusy(true);
    let out = [];
    try { out = await textSearch([query.trim(), item.city].filter(Boolean).join(", ")); } catch { /* rate limited → no results */ }
    setResults(out.slice(0, 4)); setBusy(false);
  };
  return (
    <form onSubmit={search} style={{ paddingBlock: 8, borderBlockStart: `1px solid ${P.line}` }}>
      <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: P.ink, overflowWrap: "anywhere", marginBlockEnd: 6 }}><bdi>{item.name}</bdi></span>
      <div style={{ display: "flex", gap: 8 }}>
        <input aria-label={`חיפוש אחר עבור ${item.name}`} value={query} dir="auto" onChange={(e) => setQuery(e.target.value)} style={{ ...field, flex: 1, minWidth: 0 }} />
        <button type="submit" disabled={busy} style={secondary}>{busy ? "מחפשים…" : "חיפוש"}</button>
      </div>
      <div aria-live="polite">
        {results && !results.length && <p style={{ ...caption, margin: "6px 0 0" }}>לא מצאנו. נסו שם באנגלית או שם מלא יותר.</p>}
        {(results || []).map((r) => (
          <button key={r.placeId} type="button" onClick={() => onPick({ name: r.name, place_id: r.placeId, address: r.secondary, lat: r.lat, lng: r.lng, rating: r.rating })}
            style={{ ...secondary, width: "100%", borderRadius: 12, marginBlockStart: 6, paddingBlock: 8, textAlign: "start" }}>
            <span style={{ display: "block" }}><bdi>{r.name}</bdi></span>
            <span style={{ ...caption, display: "block", fontWeight: 400 }}><bdi>{r.secondary}</bdi></span>
          </button>
        ))}
      </div>
    </form>
  );
};

export default ImportTripModal;
