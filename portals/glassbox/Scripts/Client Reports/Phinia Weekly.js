import { mountDumpFilterReport } from "../_shared/client-reports.js?v=20261027-titlebar";
import { prevMondayFriday, fmtSlashMDY } from "../_shared/mailto.js";
import { workbookToObjects, formatPyDateTime } from "../_shared/excel.js";
import { multiSheetWorkbook, applyClientReportStyle } from "../_shared/report-format.js";
import { pickVal, pickCol, parseDate, startOfDay, sumMatching, sellAccessorialDescIndex } from "../_shared/report-helpers.js?v=20261006-opcarrier";

export const meta = {
  id: "Phinia Weekly",
  title: "Phinia Weekly",
  category: "Client Reports",
  script: "Client Reports/Phinia Weekly.js",
};

// Exact OUTPUT_COLUMNS order from Phinia Weekly.py.
const OUTPUT_COLUMNS = [
  "Origin Pickup Name", "Origin Pickup City", "Origin Pickup State", "Origin Postal code", "Origin Country",
  "Destination Delivery Name", "Destination Delivery City", "Destination Country", "Destination Delivery State", "Destination Postal code",
  "IN/OUT", "Month", "Earliest Requested Pick-up Date", "Earliest Requested Delivery Date",
  "Reference Number", "TMC Order Number", "Actual Pallets", "Actual Weight",
  "Total Charges", "Linehaul", " 405 - Fuel Surcharge", "Accesorials",
  "Carrier", "Mode", "SB/NB/Corereturn", "Invoice", "Usbank Status", "Borgwarner unit", "Premium/ Regular", "Accessorial Notes",
];

/** Non-padded m.d.yyyy, matching Python's `{d.month}.{d.day}.{d.year}` (no strftime padding). */
function mdyNoPad(d) {
  return `${d.getMonth() + 1}.${d.getDate()}.${d.getFullYear()}`;
}

/** @param {unknown} value */
function money(value) {
  const n = Number(String(value ?? "").replace(/[,$]/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

/** Pickup date as YYYY-MM-DD. Column M is the expected ship date. */
function pickupKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${value.getFullYear()}-${month}-${day}`;
  }
  const text = String(value ?? "").trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  return "";
}

/**
 * @param {Record<string, unknown>} row
 * @param {{ weeks: { date: string, price: number }[], bands: { rateFrom: number, rateTo: number, rate: number }[] }} tables
 */
function splitAbfFuel(row, tables) {
  const carrier = String(row.Carrier ?? "");
  if (!/ABF/i.test(carrier)) return "skip";
  const fuelNow = money(row[" 405 - Fuel Surcharge"]);
  if (fuelNow !== null && fuelNow !== 0) return "skip";
  const linehaul = money(row.Linehaul);
  if (linehaul === null || linehaul <= 0) return "skip";
  const pickup = pickupKey(row["Earliest Requested Pick-up Date"]);
  const load = String(row["TMC Order Number"] || "").trim();
  if (!pickup) return load ? `${load} has no pickup date` : "A load has no pickup date";
  let week = null;
  for (const item of tables.weeks) {
    if (item.date <= pickup) week = item;
    else break;
  }
  if (!week) return `${load || pickup} has no EIA Monday on or before ${pickup}`;
  const price = Math.round(Number(week.price) * 1000) / 1000;
  const band = tables.bands.find((item) => price >= item.rateFrom && price <= item.rateTo + 1e-9);
  if (!band) return `${load || pickup} has no DALKO FSC band for $${price.toFixed(3)}`;
  const fuel = money(linehaul * (band.rate / 100));
  if (fuel === null) return `${load || pickup} could not be split`;
  row[" 405 - Fuel Surcharge"] = fuel;
  row.Linehaul = money(linehaul - fuel);
  return "split";
}

/**
 * @param {{ log?: (msg: string) => void }} [run]
 */
async function loadFuelTables(run) {
  const { RACK_ORIGIN, rackAuthHeaders } = await import("../../../../shared/js/ftp-rack.js?v=20261123-outlook-mail");
  let res;
  try {
    res = await fetch(`${RACK_ORIGIN}/api/diesel`, {
      cache: "no-store",
      headers: await rackAuthHeaders(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/sign in/i.test(message)) throw err instanceof Error ? err : new Error(message);
    throw new Error("The diesel tables could not be reached.");
  }
  /** @type {{ ok?: boolean, error?: string, weeks?: { date: string, price: number }[], bands?: { rateFrom: number, rateTo: number, rate: number }[], added?: string[], latest?: string, needKey?: boolean }} */
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401 || res.status === 403) throw new Error("Sign in again to use the diesel tables.");
  if (!res.ok || !data.ok || !Array.isArray(data.weeks) || !Array.isArray(data.bands)) {
    throw new Error(data.error || `The rack answered ${res.status}.`);
  }
  data.weeks.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  data.bands.sort((a, b) => a.rateFrom - b.rateFrom);
  const log = run && run.log;
  if (typeof log === "function") {
    const added = Array.isArray(data.added) ? data.added : [];
    if (added.length) log(`ABF fuel: added EIA ${added.join(", ")}.`);
    if (data.needKey) log("ABF fuel: EIA_API_KEY is not on the rack. Stored weeks were used.");
    else if (data.error) log(`ABF fuel: ${data.error}`);
    else if (data.latest) log(`ABF fuel: EIA is current through ${data.latest}.`);
  }
  return data;
}

/** Stringify like Python str(Timestamp) / str(cell). */
function pyStr(v) {
  if (v == null || v === "") return "";
  if (v instanceof Date) return formatPyDateTime(v);
  return String(v).trim();
}

/** @param {Record<string, unknown>} row @param {string[]} headers */
function findExpectedDelivery(row, headers) {
  for (const name of ["EXPECTED DELIVERY DATE", "EXPECTED DELIVERY", "Exp Delivery Date", "DELIVERY DATE (EXPECT)"]) {
    const col = pickCol(row, [name]);
    if (col.key && pyStr(col.value)) return pyStr(col.value);
  }
  for (const h of headers) {
    const up = String(h).trim().toUpperCase();
    if (up.includes("EXPECTED DELIVERY") || up === "DELIVERY DATE (EXPECT)") {
      const s = pyStr(row[h]);
      if (s) return s;
    }
  }
  const actual = pickCol(row, ["ACTUAL DELIVERY DATE"]);
  if (actual.key && pyStr(actual.value)) return pyStr(actual.value);
  return "";
}

/** @param {Record<string, unknown>} row */
function findCarrier1(row) {
  for (const alias of ["CARRIER NAME1", "CARRIER1"]) {
    const col = pickCol(row, [alias]);
    if (col.key && String(col.value ?? "").trim()) return String(col.value).trim();
  }
  return "";
}

/** @param {Record<string, unknown>} row @param {string[]} headers */
function accessorialsAndNotes(row, headers) {
  let total = 0;
  const names = [];
  headers.forEach((h, idx) => {
    const match = /^SELL ACCESSORIAL(\d+)(?:\.\d+)?$/i.exec(String(h).trim());
    if (!match) return;
    const raw = row[h];
    if (raw == null || raw === "") return;
    const val = Number(String(raw).replace(/[,$]/g, ""));
    if (Number.isNaN(val) || val === 0) return;
    total += val;
    const descIdx = sellAccessorialDescIndex(headers, idx, Number(match[1]));
    if (descIdx >= 0) {
      const nameVal = row[headers[descIdx]];
      if (nameVal != null && String(nameVal).trim()) names.push(String(nameVal).trim());
    }
  });
  return { total, notes: names.join(", ") };
}

/** @param {Record<string, unknown>} row @param {string[]} headers */
function mapPhiniaRow(row, headers) {
  const shipRaw = (() => {
    // Mirror pandas: blank ACTUAL SHIP DATE is NaN (truthy under `or`), so do not
    // fall through to EXPECTED when the ACTUAL column exists.
    const actual = pickCol(row, ["ACTUAL SHIP DATE"]);
    if (actual.key) return actual.value;
    return pickVal(row, ["EXPECTED SHIP DATE"]);
  })();
  const shipDt = parseDate(shipRaw);
  const month = shipDt ? shipDt.toLocaleString("en-US", { month: "long" }) : "";

  const totalChargesCol = pickCol(row, ["TOTAL RECEIVABLE AMOUNT"]);
  const totalCharges = totalChargesCol.key ? totalChargesCol.value : 0;

  const carrier1 = findCarrier1(row);
  const paidDate = pickVal(row, ["Paid Date"]);
  const { total: accessorials, notes } = accessorialsAndNotes(row, headers);

  const out = {
    "Origin Pickup Name": String(pickVal(row, ["ORIGIN NAME"]) ?? "").trim(),
    "Origin Pickup City": String(pickVal(row, ["ORIGIN CITY"]) ?? "").trim(),
    "Origin Pickup State": String(pickVal(row, ["ORIGIN STATE"]) ?? "").trim(),
    "Origin Postal code": String(pickVal(row, ["ORIGIN POSTAL"]) ?? "").trim(),
    "Origin Country": String(pickVal(row, ["ORIGIN COUNTRY"]) ?? "").trim(),
    "Destination Delivery Name": String(pickVal(row, ["DESTINATION NAME"]) ?? "").trim(),
    "Destination Delivery City": String(pickVal(row, ["DESTINATION CITY"]) ?? "").trim(),
    "Destination Country": String(pickVal(row, ["DESTINATION COUNTRY"]) ?? "").trim(),
    "Destination Delivery State": String(pickVal(row, ["DESTINATION STATE"]) ?? "").trim(),
    "Destination Postal code": String(pickVal(row, ["DESTINATION POSTAL"]) ?? "").trim(),
    "IN/OUT": "OUT",
    Month: month,
    "Earliest Requested Pick-up Date": pyStr(pickVal(row, ["EXPECTED SHIP DATE"])),
    "Earliest Requested Delivery Date": findExpectedDelivery(row, headers),
    "Reference Number": String(pickVal(row, ["Delivery No."]) ?? "").trim(),
    "TMC Order Number": String(pickVal(row, ["LOAD NO"]) ?? "").trim(),
    "Actual Pallets": sumMatching(row, /HDLG UNITS/i),
    "Actual Weight": sumMatching(row, /^WEIGHT/i),
    "Total Charges": totalCharges,
    Linehaul: (() => {
      const c = pickCol(row, ["SELL FREIGHT1"]);
      return c.key ? c.value : 0;
    })(),
    " 405 - Fuel Surcharge": (() => {
      const c = pickCol(row, ["SELL FUEL1"]);
      return c.key ? c.value : 0;
    })(),
    Accesorials: accessorials,
    Carrier: carrier1 ? `DALKO RES/${carrier1}` : "DALKO RES/",
    Mode: "LTL",
    "SB/NB/Corereturn": "NB",
    Invoice: String(pickVal(row, ["LOAD NO"]) ?? "").trim(),
    "Usbank Status": String(paidDate ?? "").trim() ? "PAID" : "UNPAID",
    "Borgwarner unit": "712",
    "Premium/ Regular": "Regular",
    "Accessorial Notes": notes,
  };

  /** @type {Record<string, unknown>} */
  const ordered = {};
  for (const col of OUTPUT_COLUMNS) ordered[col] = out[col] ?? "";
  return { row: ordered, shipDt };
}

export async function loadGui(parent, ctx) {
  mountDumpFilterReport(parent, ctx, {
    title: meta.title,
    category: meta.category,
    instructions: `Concept:
Weekly report for Phinia that generates two tabs in the output:
1) Year to Date (current year through today)
2) Previous calendar week (Sunday through Saturday, by Ship Date)
Processes TMS Data Dump files to generate formatted reports.

Workflow:
1. Run a TMS Data Dump for Client: Phinia.
2. Use Ship Dates covering the beginning of the year through last Saturday. (This gives us a YTD and previous week tabs in one process.)
3. Upload that report into the tool.
4. The tool will generate the final output with Year to Date and Previous Week tabs.
5. ABF loads with no fuel are split from the weekly U.S. diesel average and the DALKO FSC table. The pickup date chooses the Monday. Fuel is that percent of the linehaul, and the linehaul drops by the same amount.
6. Use Email External to prefill your email client with recipients and subject.
7. All progress is reported in the launcher console.`,
    howto: {
      type: "Data Dump",
      date: "Ship Date",
      time: "Year start through last Saturday",
      clients: "Phinia",
    },
    sheetName: "Year to Date",
    async buildWorkbook(buffer, run) {
      const { rows, headers } = workbookToObjects(buffer);
      const mapped = rows.map((row) => mapPhiniaRow(row, headers));
      const log = run && typeof run.log === "function" ? run.log : () => {};
      try {
        const tables = await loadFuelTables(run);
        const notes = [];
        let split = 0;
        for (const item of mapped) {
          const result = splitAbfFuel(item.row, tables);
          if (result === "split") split += 1;
          else if (result !== "skip") notes.push(result);
        }
        log(`ABF fuel: split ${split.toLocaleString()} loads.`);
        if (notes.length) {
          const shown = notes.slice(0, 8).join("; ");
          const more = notes.length > 8 ? ` (+${notes.length - 8} more)` : "";
          log(`ABF fuel: left all-in: ${shown}${more}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "The diesel tables could not be read.";
        log(`ABF fuel: ${message} ABF loads were left all-in.`);
      }

      const today = startOfDay(new Date());
      const ytdStart = new Date(today.getFullYear(), 0, 1);

      const daysSinceSunday = (today.getDay() + 0) % 7; // JS getDay: Sun=0
      const currentWeekSunday = new Date(today);
      currentWeekSunday.setDate(today.getDate() - daysSinceSunday);
      const prevWeekSunday = new Date(currentWeekSunday);
      prevWeekSunday.setDate(currentWeekSunday.getDate() - 7);
      const prevWeekSaturday = new Date(prevWeekSunday);
      prevWeekSaturday.setDate(prevWeekSunday.getDate() + 6);

      const ytd = mapped
        .filter(({ shipDt }) => !shipDt || (startOfDay(shipDt).getTime() >= ytdStart.getTime() && startOfDay(shipDt).getTime() <= today.getTime()))
        .map((x) => x.row);
      const week = mapped
        .filter(({ shipDt }) => {
          if (!shipDt) return false;
          const t = startOfDay(shipDt).getTime();
          return t >= prevWeekSunday.getTime() && t <= prevWeekSaturday.getTime();
        })
        .map((x) => x.row);

      const weekTabLabel = `${mdyNoPad(prevWeekSunday)} - ${mdyNoPad(prevWeekSaturday)}`.slice(0, 31);

      const wb = multiSheetWorkbook([
        { name: "Year to Date", rows: ytd, headers: OUTPUT_COLUMNS },
        { name: weekTabLabel, rows: week, headers: OUTPUT_COLUMNS },
      ]);
      applyClientReportStyle(wb, { zebra: false, autosizeMax: 50, centerData: false });
      if (!wb.Workbook) wb.Workbook = {};
      wb.Workbook.Views = [{ activeTab: 1 }];

      const dateRange = `${mdyNoPad(prevWeekSunday)} - ${mdyNoPad(prevWeekSaturday)}`;
      const name = `Phinia Shipments ${dateRange}.xlsx`;

      return { workbook: wb, name, rowCount: ytd.length + week.length };
    },
    emailDraft: () => {
      const { monday, friday } = prevMondayFriday();
      const dateRange = `${fmtSlashMDY(monday, "/")} - ${fmtSlashMDY(friday, "/")}`;
      return {
        label: "Email External",
        to: "rgaribay@phinia.com;ebecerra@phinia.com;logistics.slp1@phinia.com",
        cc: "Jared.Grandy@shipdalko.com;Ramon.Villegas@shipdalko.com",
        subject: `Weekly Report for ${dateRange}`,
        body: "Attached is your weekly report for last week's loads.",
      };
    },
  });
}
