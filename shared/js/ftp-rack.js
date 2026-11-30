import { getAccessToken, getAccount, getRackToken } from "./auth.js?v=20261123-outlook-mail";

/**
 * Bridge to the FTP rack on DELTA at https://delta.shipdalko.com.
 */

export const RACK_ORIGIN = "https://delta.shipdalko.com";

export function isLocalBuild() {
  const host = location.hostname;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  );
}

let cachedToken = "";
/** @type {Promise<string> | null} */
let tokenFlight = null;

/**
 * One sign-in for every rack call. Parallel checks were each asking Microsoft
 * at the same time, and the losers came back with no token.
 */
function rackToken() {
  if (cachedToken) return Promise.resolve(cachedToken);
  if (!tokenFlight) {
    tokenFlight = (async () => {
      try {
        await getAccessToken({ interactive: false });
        if (!getRackToken() && getAccount()) await getAccessToken({ interactive: true });
        cachedToken = getRackToken();
        return cachedToken;
      } finally {
        tokenFlight = null;
      }
    })();
  }
  return tokenFlight;
}

export async function rackAuthHeaders(extra = {}) {
  const token = await rackToken();
  if (!token) {
    throw new Error(getAccount() ? "Sign in again to use the rack." : "Sign in to use the rack.");
  }
  return { ...extra, Authorization: `Bearer ${token}` };
}

/**
 * @param {(headers: Record<string, string>) => Promise<Response>} run
 * @param {boolean} [retried]
 */
async function withRackAuth(run, retried = false) {
  const res = await run(await rackAuthHeaders());
  if (res.status !== 401 || retried) return res;
  cachedToken = "";
  if (getAccount()) await getAccessToken({ interactive: true });
  cachedToken = getRackToken();
  if (!cachedToken) return res;
  return withRackAuth(run, true);
}

async function readBody(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

/**
 * Tell DELTA what this person just did. A missed line does not block the page.
 * @param {"page"|"tool"|"report"|"run"|"save"|"send"|"email"|"theme"|"on"|"off"} kind
 * @param {string} [name]
 */
export function recordActivity(kind, name = "") {
  const key = String(kind || "").trim();
  if (!key || !getAccount()) return Promise.resolve();
  const label = String(name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  return (async () => {
    try {
      const headers = await rackAuthHeaders({ "Content-Type": "application/json" });
      await fetch(`${RACK_ORIGIN}/api/activity`, {
        method: "POST",
        cache: "no-store",
        headers,
        body: JSON.stringify({ kind: key, name: label }),
      });
    } catch {
      /* The page still works when the activity line cannot be stored. */
    }
  })();
}

export async function fetchRack() {
  const res = await withRackAuth((headers) =>
    fetch(`${RACK_ORIGIN}/api/rack`, {
      cache: "no-store",
      headers,
    })
  );
  if (res.status === 401 || res.status === 403) throw new Error("Sign in again to use the rack.");
  if (!res.ok) throw new Error(`The rack answered ${res.status}.`);
  return res.json();
}

/**
 * Ask DELTA to log in to one service and report that result.
 * A 4xx with `{ ok: false, error }` is the service's answer, not a transport failure.
 * `record` writes a "Tested …" line. Health checks on sign-in pass false.
 * @param {string} connectionId
 * @param {{ record?: boolean }} [opts]
 * @returns {Promise<{ ok?: boolean, error?: string, detail?: string, message?: string }>}
 */
export async function testRackConnection(connectionId, opts = {}) {
  const quiet = opts.record === false ? "?quiet=1" : "";
  const res = await withRackAuth((headers) =>
    fetch(`${RACK_ORIGIN}/api/connections/${encodeURIComponent(connectionId)}/test${quiet}`, {
      method: "POST",
      cache: "no-store",
      headers,
    })
  );
  /** @type {{ ok?: boolean, error?: string, detail?: string, message?: string }} */
  let data = await readBody(res);
  if (!res.ok && data.ok == null && !data.error) {
    throw new Error(`The rack answered ${res.status}.`);
  }
  if (typeof data.ok === "boolean" || data.error) return data;

  const deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const rack = await fetchRack();
    const unit = (rack.connections || []).find((item) => item.id === connectionId);
    if (!unit) throw new Error("That connection is no longer on the rack.");
    if (unit.phase === "busy") continue;
    if (unit.phase === "ok") return { ok: true, detail: unit.detail || "Logged in." };
    if (unit.phase === "fault" || unit.phase === "off") {
      return { ok: false, error: unit.detail || "The login failed." };
    }
  }
  throw new Error("The rack started the login check, but did not finish in time.");
}

/**
 * Post a finished file to one rack unit and wait until that unit finishes the FTP.
 * @param {string} connectionId
 * @param {string} filename
 * @param {string | Blob} body
 * @returns {Promise<string>}
 */
export async function sendToRack(connectionId, filename, body) {
  const res = await withRackAuth((headers) =>
    fetch(`${RACK_ORIGIN}/api/connections/${encodeURIComponent(connectionId)}/send`, {
      method: "POST",
      headers: { ...headers, "X-Filename": filename },
      body,
    })
  );
  /** @type {{ error?: string }} */
  const data = await readBody(res);
  if (!res.ok) throw new Error(data.error || `The rack refused the file (${res.status}).`);
  return waitForSend(connectionId, filename);
}

/**
 * @param {string} connectionId
 * @param {string} filename
 */
async function waitForSend(connectionId, filename) {
  const deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const rack = await fetchRack();
    const unit = (rack.connections || []).find((item) => item.id === connectionId);
    if (!unit) throw new Error("That connection is no longer on the rack.");
    if (unit.phase === "busy") continue;
    if (unit.lastFile !== filename) continue;
    if (unit.phase === "ok") return unit.detail || `Sent ${filename}`;
    throw new Error(unit.detail || "TMS did not accept the file.");
  }
  throw new Error("The rack accepted the file, but did not finish in time. Check the rack log on DELTA.");
}
