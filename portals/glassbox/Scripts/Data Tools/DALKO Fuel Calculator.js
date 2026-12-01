import { mountToolShell } from "../_shared/tool-shell.js?v=20261120-tool-headers";

export const meta = {
  id: "DALKO Fuel Calculator",
  title: "DALKO Fuel Calculator",
  category: "Data Tools",
  script: "Data Tools/DALKO Fuel Calculator.js",
};

/**
 * @typedef {{ date: string, price: number }} FuelWeek
 * @typedef {{ rateFrom: number, rateTo: number, rate: number }} FuelBand
 * @typedef {{ weeks: FuelWeek[], bands: FuelBand[], latest?: string, needKey?: boolean, error?: string }} FuelTables
 */

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function money(value) {
  const n = Number(String(value ?? "").replace(/[,$]/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function formatMoney(value) {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function todayKey() {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** @param {string} iso */
function formatMDY(iso) {
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return iso;
  return `${Number(month)}/${Number(day)}/${year}`;
}

/** @param {FuelWeek[]} weeks @param {string} key */
function weekFor(weeks, key) {
  let found = null;
  for (const week of weeks) {
    if (week.date <= key) found = week;
    else break;
  }
  return found;
}

/** @param {FuelBand[]} bands @param {number} price */
function bandFor(bands, price) {
  return bands.find((band) => price >= band.rateFrom && price <= band.rateTo + 1e-9) || null;
}

/** @param {{ log?: (msg: string) => void }} ctx */
async function loadFuelTables(ctx) {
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
  /** @type {FuelTables & { ok?: boolean }} */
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
  if (data.needKey) ctx.log("DALKO fuel: EIA_API_KEY is not on the rack. Stored weeks were used.");
  else if (data.error) ctx.log(`DALKO fuel: ${data.error}`);
  else if (data.latest) ctx.log(`DALKO fuel: EIA is current through ${data.latest}.`);
  return data;
}

/**
 * @param {HTMLElement} parent
 * @param {{ onBack: () => void, log: (msg: string) => void }} ctx
 */
export async function loadGui(parent, ctx) {
  const shell = mountToolShell(parent, {
    title: meta.title,
    pageHeader: true,
    category: meta.category,
    instructions: `Pick a date and type a freight amount. The date uses the latest U.S. diesel Monday on or before that day. The DALKO table turns that price into a percent. Fuel is that percent of the freight, and the new freight is what remains.

Example: freight 100 and 20% fuel becomes fuel 20.00 and new freight 80.00.`,
    onBack: ctx.onBack,
    log: ctx.log,
  });

  shell.body.innerHTML = `
    <div class="gb-fx-board">
      <section class="gb-fx-col" aria-label="Date">
        <p class="gb-zip-block-title">Date</p>
        <label class="gb-zip-field">Pickup or ship date
          <input data-date type="date" />
        </label>
        <p class="gb-fx-rate-meta" data-date-meta>Loading the diesel log…</p>
      </section>

      <section class="gb-fx-col gb-fx-col--mid" aria-label="Diesel average and DALKO percent">
        <p class="gb-zip-block-title">Rate</p>
        <div class="gb-fx-lines">
          <div class="gb-fx-line gb-fx-line--out">
            <span class="gb-fx-label">U.S. average</span>
            <span class="gb-fx-out-value" data-avg>—</span>
          </div>
          <div class="gb-fx-line gb-fx-line--out">
            <span class="gb-fx-label">EIA Monday</span>
            <span class="gb-fx-out-value" data-monday>—</span>
          </div>
          <div class="gb-fx-line gb-fx-line--out gb-fx-line--total">
            <span class="gb-fx-label">DALKO fuel</span>
            <span class="gb-fx-out-value" data-percent>—</span>
          </div>
        </div>
      </section>

      <section class="gb-fx-col" aria-label="Freight split">
        <p class="gb-zip-block-title">Freight</p>
        <label class="gb-zip-field">All-in freight
          <input data-freight type="text" inputmode="decimal" placeholder="0.00" autocomplete="off" />
        </label>
        <div class="gb-fx-lines" data-output></div>
        <div class="gb-fx-col-actions">
          <button type="button" class="btn btn-danger" data-clear>Clear</button>
        </div>
      </section>
    </div>
  `;

  const dateEl = /** @type {HTMLInputElement} */ (shell.body.querySelector("[data-date]"));
  const dateMetaEl = /** @type {HTMLElement} */ (shell.body.querySelector("[data-date-meta]"));
  const avgEl = /** @type {HTMLElement} */ (shell.body.querySelector("[data-avg]"));
  const mondayEl = /** @type {HTMLElement} */ (shell.body.querySelector("[data-monday]"));
  const percentEl = /** @type {HTMLElement} */ (shell.body.querySelector("[data-percent]"));
  const freightEl = /** @type {HTMLInputElement} */ (shell.body.querySelector("[data-freight]"));
  const outputEl = /** @type {HTMLElement} */ (shell.body.querySelector("[data-output]"));
  const clearBtn = /** @type {HTMLButtonElement} */ (shell.body.querySelector("[data-clear]"));

  /** @type {FuelTables | null} */
  let tables = null;
  /** @type {number | null} */
  let activePercent = null;

  dateEl.value = todayKey();

  function paintOutputs() {
    const freight = money(freightEl.value);
    const fuel = freight != null && freight > 0 && activePercent != null ? money(freight * (activePercent / 100)) : null;
    const next = freight != null && fuel != null ? money(freight - fuel) : null;
    const rows = [
      ["Fuel", fuel],
      ["New freight", next],
    ];
    outputEl.innerHTML = rows
      .map(([label, value]) => {
        const copyValue = value == null ? "" : value.toFixed(2);
        return `
          <div class="gb-fx-line gb-fx-line--out">
            <span class="gb-fx-label">${label}</span>
            <span class="gb-fx-out-value">${value == null ? "—" : formatMoney(value)}</span>
            <button type="button" class="btn btn-ghost gb-fx-copy" data-copy ${copyValue ? "" : "disabled"}>${copyValue ? "Copy" : "Copy"}</button>
          </div>`;
      })
      .join("");
    outputEl.querySelectorAll("[data-copy]").forEach((button, index) => {
      const value = rows[index][1];
      button.addEventListener("click", () => {
        if (value == null) return;
        const text = value.toFixed(2);
        navigator.clipboard.writeText(text).then(
          () => {
            button.textContent = "Copied";
            window.setTimeout(() => {
              button.textContent = "Copy";
            }, 900);
            ctx.log(`Copied ${text}`);
          },
          () => {}
        );
      });
    });
  }

  function paintRate() {
    activePercent = null;
    avgEl.textContent = "—";
    mondayEl.textContent = "—";
    percentEl.textContent = "—";
    if (!tables) {
      dateMetaEl.textContent = "The diesel log is not loaded.";
      paintOutputs();
      return;
    }
    const key = dateEl.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      dateMetaEl.textContent = "Choose a date.";
      paintOutputs();
      return;
    }
    const week = weekFor(tables.weeks, key);
    if (!week) {
      dateMetaEl.textContent = `No EIA Monday on or before ${formatMDY(key)}.`;
      paintOutputs();
      return;
    }
    const price = Math.round(Number(week.price) * 1000) / 1000;
    const band = bandFor(tables.bands, price);
    avgEl.textContent = `$${price.toFixed(3)}`;
    mondayEl.textContent = formatMDY(week.date);
    if (!band) {
      dateMetaEl.textContent = `$${price.toFixed(3)} is outside the DALKO table.`;
      paintOutputs();
      return;
    }
    activePercent = band.rate;
    percentEl.textContent = `${band.rate}%`;
    dateMetaEl.textContent =
      week.date === key
        ? "This date is an EIA Monday."
        : `Using the Monday of ${formatMDY(week.date)}.`;
    paintOutputs();
  }

  dateEl.addEventListener("change", paintRate);
  freightEl.addEventListener("input", paintOutputs);
  clearBtn.addEventListener("click", () => {
    freightEl.value = "";
    dateEl.value = todayKey();
    paintRate();
    ctx.log("Cleared the fuel calculator.");
  });

  shell.setStatus("Loading diesel log…");
  try {
    tables = await loadFuelTables(ctx);
    shell.setStatus("Ready");
  } catch (err) {
    const message = err instanceof Error ? err.message : "The diesel tables could not be read.";
    dateMetaEl.textContent = message;
    shell.setStatus("Diesel log unavailable");
    ctx.log(message);
  }
  paintRate();
}
