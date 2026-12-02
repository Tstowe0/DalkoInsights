import {
  AUTH_ALLOWED_DOMAIN,
  AUTH_CLIENT_ID,
  AUTH_ERROR_KEY,
  AUTH_SCOPES,
  AUTH_TENANT_ID,
} from "./auth-config.js?v=20260915-app3";

const MSAL_SOURCES = [
  "https://alcdn.msauth.net/browser/2.35.0/js/msal-browser.min.js",
  "https://alcdn.msftauth.net/browser/2.35.0/js/msal-browser.min.js",
];

/** @type {import("@azure/msal-browser").PublicClientApplication | null} */
let pca = null;
/** @type {import("@azure/msal-browser").AccountInfo | null} */
let activeAccount = null;
let savedId = "";
let savedAccess = "";

export function getRedirectUri() {
  const { origin, pathname } = window.location;
  if (/\/index-test\.html$/i.test(pathname)) {
    const dir = pathname.replace(/index-test\.html$/i, "");
    return `${origin}${dir.endsWith("/") ? dir : `${dir}/`}`;
  }
  const dir = pathname.replace(/\/index\.html$/i, "/");
  const withSlash = dir.endsWith("/") ? dir : `${dir}/`;
  return `${origin}${withSlash}`;
}

function configured() {
  return Boolean(AUTH_CLIENT_ID && AUTH_TENANT_ID);
}

/**
 * @param {import("@azure/msal-browser").AccountInfo | null | undefined} account
 */
function emailOf(account) {
  return String(account?.username ?? "").toLowerCase();
}

/**
 * @param {import("@azure/msal-browser").AccountInfo | null | undefined} account
 */
function isAllowed(account) {
  const email = emailOf(account);
  return email.endsWith(`@${AUTH_ALLOWED_DOMAIN}`);
}

function setAuthError(code) {
  try {
    sessionStorage.setItem(AUTH_ERROR_KEY, code);
  } catch {
    /* ignore */
  }
}

export function consumeAuthError() {
  try {
    const code = sessionStorage.getItem(AUTH_ERROR_KEY);
    if (code) sessionStorage.removeItem(AUTH_ERROR_KEY);
    return code;
  } catch {
    return null;
  }
}

function msalLib() {
  return /** @type {{ PublicClientApplication?: unknown } | undefined} */ (
    /** @type {{ msal?: { PublicClientApplication?: unknown } }} */ (window).msal
  );
}

/**
 * @param {string} src
 * @returns {Promise<{ PublicClientApplication: unknown }>}
 */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    el.onload = () => {
      const lib = msalLib();
      if (!lib?.PublicClientApplication) {
        reject(new Error("Microsoft sign-in library did not load."));
        return;
      }
      resolve(/** @type {{ PublicClientApplication: unknown }} */ (lib));
    };
    el.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(el);
  });
}

async function loadMsal() {
  const existing = msalLib();
  if (existing?.PublicClientApplication) {
    return /** @type {{ PublicClientApplication: unknown }} */ (existing);
  }
  let lastErr = new Error("Could not load Microsoft sign-in.");
  for (const src of MSAL_SOURCES) {
    try {
      return await loadScript(src);
    } catch (err) {
      lastErr = err instanceof Error ? err : lastErr;
    }
  }
  throw lastErr;
}

function loginRequest() {
  return {
    scopes: AUTH_SCOPES,
  };
}

/**
 * @param {import("@azure/msal-browser").AccountInfo} account
 */
async function rejectIfDisallowed(account) {
  if (isAllowed(account)) return account;
  setAuthError("AccessDenied");
  activeAccount = null;
  pca?.setActiveAccount(null);
  await pca?.logoutRedirect({
    account,
    postLogoutRedirectUri: getRedirectUri(),
  });
  return null;
}

export async function initAuth() {
  if (!configured()) return { account: null, justSignedIn: false };
  const msal = await loadMsal();
  const redirectUri = getRedirectUri();
  pca = new msal.PublicClientApplication({
    auth: {
      clientId: AUTH_CLIENT_ID,
      authority: `https://login.microsoftonline.com/${AUTH_TENANT_ID}`,
      redirectUri,
      postLogoutRedirectUri: redirectUri,
      navigateToLoginRequestUrl: false,
    },
    cache: {
      cacheLocation: "localStorage",
      storeAuthStateInCookie: false,
    },
  });
  if (typeof pca.initialize === "function") await pca.initialize();

  const result = await pca.handleRedirectPromise();
  if (result?.account) {
    pca.setActiveAccount(result.account);
    activeAccount = await rejectIfDisallowed(result.account);
    if (activeAccount) remember(result);
    rememberGreetingName(activeAccount);
    return { account: activeAccount, justSignedIn: Boolean(activeAccount) };
  }

  const accounts = pca.getAllAccounts();
  if (!accounts.length) {
    activeAccount = null;
    rememberGreetingName(null);
    return { account: null, justSignedIn: false };
  }

  const account = accounts[0];
  pca.setActiveAccount(account);
  activeAccount = await rejectIfDisallowed(account);
  rememberGreetingName(activeAccount);
  return { account: activeAccount, justSignedIn: false };
}

export function isAuthConfigured() {
  return configured();
}

export function getAccount() {
  return activeAccount;
}

export function getEmail() {
  return emailOf(activeAccount);
}

function nameKey(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

/** Only Terry Stowe (@shipdalko.com) may reveal DAT service-account secrets. */
export function canRevealDatSecrets() {
  const email = getEmail();
  if (!email.endsWith(`@${AUTH_ALLOWED_DOMAIN}`)) return false;
  const name = nameKey(activeAccount?.name || getDisplayName());
  const local = email.split("@")[0].replaceAll(".", "");
  return name === "terrystowe" || name === "stoweterry" || local === "tstowe" || local === "terrystowe";
}

function remember(result) {
  if (!result) return;
  if (result.idToken) savedId = result.idToken;
  if (result.accessToken) savedAccess = result.accessToken;
}

/** Unix expiry in ms, or 0 when the token has no readable exp. */
function jwtExpMs(token) {
  const part = String(token || "").split(".")[1];
  if (!part) return 0;
  try {
    const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
    const exp = Number(JSON.parse(atob(padded)).exp);
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/**
 * The rack accepts the sign-in token or the Graph access token.
 * Send whichever one stays valid longer so an expired id token is not reused
 * while the access token is still good.
 */
export function getRackToken() {
  const idExp = jwtExpMs(savedId);
  const accessExp = jwtExpMs(savedAccess);
  if (savedId && idExp >= accessExp) return savedId;
  return savedAccess || savedId || "";
}

/** One Microsoft token request at a time. Parallel silent calls were failing the losers. */
let tokenChain = Promise.resolve();

/**
 * @param {() => Promise<string | null>} work
 */
function enqueueToken(work) {
  const run = tokenChain.then(work, work);
  tokenChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

/**
 * @param {{ interactive?: boolean, remember?: boolean, scopes?: string[], forceRefresh?: boolean }} opts
 */
async function acquireAccessToken(opts) {
  if (!pca || !activeAccount) return null;
  const interactive = opts.interactive !== false;
  const keep = opts.remember !== false;
  const scopes = Array.isArray(opts.scopes) && opts.scopes.length ? opts.scopes : AUTH_SCOPES;
  const request = { scopes, account: activeAccount, forceRefresh: Boolean(opts.forceRefresh) };
  try {
    const silent = await pca.acquireTokenSilent(request);
    if (keep) remember(silent);
    return silent?.accessToken ?? null;
  } catch {
    if (!interactive) return null;
    try {
      const popup = await pca.acquireTokenPopup(request);
      if (keep) remember(popup);
      if (popup?.account) {
        pca.setActiveAccount(popup.account);
        activeAccount = popup.account;
      }
      return popup?.accessToken ?? null;
    } catch {
      return null;
    }
  }
}

export function getAccessToken(opts = {}) {
  return enqueueToken(() => acquireAccessToken(opts));
}

const GREETING_NAME_KEY = "dalko.insights.greetingName";

/**
 * @param {import("@azure/msal-browser").AccountInfo | null | undefined} account
 */
function rememberGreetingName(account) {
  const label = String(account?.name || account?.username || "").trim();
  try {
    if (label) sessionStorage.setItem(GREETING_NAME_KEY, label);
    else sessionStorage.removeItem(GREETING_NAME_KEY);
  } catch {
    /* ignore */
  }
}

/** @param {string} raw */
function firstNameFrom(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (value.includes(",")) {
    const given = value.split(",")[1]?.trim().split(/\s+/)[0];
    if (given) return given;
  }
  const first = value.replace(/@.*$/, "").split(/[\s._-]+/).filter(Boolean)[0];
  if (!first) return "";
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function nameFromLocalCache() {
  try {
    const saved = sessionStorage.getItem(GREETING_NAME_KEY);
    if (saved) return saved;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const raw = localStorage.getItem(key);
      if (!raw || raw[0] !== "{") continue;
      const parsed = JSON.parse(raw);
      const username = String(parsed?.username || "");
      if (!username.toLowerCase().endsWith(`@${AUTH_ALLOWED_DOMAIN}`)) continue;
      return String(parsed?.name || username);
    }
  } catch {
    /* ignore */
  }
  return "";
}

export function getDisplayName() {
  return String(activeAccount?.name || getEmail() || nameFromLocalCache() || "Signed in");
}

/** Morning until noon, afternoon until 5pm, evening after. */
export function getDaypartGreeting(now = new Date()) {
  const hour = now.getHours();
  if (hour < 12) return "Good Morning";
  if (hour < 17) return "Good Afternoon";
  return "Good Evening";
}

/** First name from the Microsoft account, else the email local-part. */
export function getGreetingName() {
  return (
    firstNameFrom(activeAccount?.name) ||
    firstNameFrom(getEmail()) ||
    firstNameFrom(nameFromLocalCache()) ||
    "there"
  );
}

export function getAccountGreeting() {
  return `${getDaypartGreeting()}, ${getGreetingName()}`;
}

/** @param {ParentNode} [root] */
export function paintSidebarGreeting(root = document) {
  const hello = getDaypartGreeting();
  const name = getGreetingName();
  const line = `${hello}, ${name}`;
  root.querySelectorAll("[data-sidebar-hello]").forEach((el) => {
    el.textContent = hello;
  });
  root.querySelectorAll("[data-sidebar-name]").forEach((el) => {
    el.textContent = name;
  });
  root.querySelectorAll("[data-sidebar-greeting]").forEach((el) => {
    el.textContent = line;
  });
}

export function getInitials() {
  const name = getDisplayName();
  const parts = name.replace(/@.*$/, "").split(/[\s.]+/).filter(Boolean);
  const letters = (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "");
  return letters.toUpperCase() || "D";
}

export async function signIn() {
  if (!pca) throw new Error("Sign-in is not ready.");
  await pca.loginRedirect(loginRequest());
}

export async function signInPopup() {
  if (!pca) throw new Error("Sign-in is not ready.");
  const result = await pca.loginPopup(loginRequest());
  if (!result?.account) return null;
  pca.setActiveAccount(result.account);
  activeAccount = await rejectIfDisallowed(result.account);
  if (activeAccount) remember(result);
  rememberGreetingName(activeAccount);
  return activeAccount;
}

export async function signOut() {
  const account = activeAccount;
  activeAccount = null;
  rememberGreetingName(null);
  if (!pca) {
    window.location.assign(getRedirectUri());
    return;
  }
  await pca.logoutRedirect({
    account: account ?? undefined,
    postLogoutRedirectUri: getRedirectUri(),
  });
}
