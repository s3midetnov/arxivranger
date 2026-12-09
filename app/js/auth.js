// Optional Google sign-in with our own bearer-token sessions (server/app.py). No cookies.
// Local data is never touched by signing in or out. The session token lives in IndexedDB under "auth:token"
// (settings keys starting with "auth:" are excluded from backups and never imported).
import { getSetting, setSetting, deleteSetting } from "./db.js";
import { API_BASE, GOOGLE_CLIENT_ID } from "./config.js";

const TOKEN = "auth:token", PROFILE = "auth:profile";
let token = null, user = null;
const listeners = new Set();

export const authConfigured = () => Boolean(API_BASE && GOOGLE_CLIENT_ID);
export const getUser = () => user;
export const onAuthChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach((fn) => fn(user));

async function clearLocalSession() {
  token = user = null;
  await Promise.all([deleteSetting(TOKEN), deleteSetting(PROFILE)]);
  emit();
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  } catch {
    const e = new Error("You appear to be offline. Try again when you have a connection.");
    e.status = 0;
    throw e;
  }
  if (res.status === 401 && auth && token) await clearLocalSession();  // a real 401 = signed out; offline never gets here
  if (!res.ok) {
    const e = new Error(res.status === 401 ? "Sign-in failed. Please try again." : `Server error (${res.status}).`);
    e.status = res.status;
    throw e;
  }
  return res.status === 204 ? null : res.json();
}

/** Load the cached session; revalidate in the background. Offline = keep the cached profile. */
export async function initAuth() {
  if (!authConfigured()) return;
  token = await getSetting(TOKEN, null);
  user = token ? await getSetting(PROFILE, null) : null;
  if (token) {
    emit();
    api("/api/me").then(async (u) => { user = u; await setSetting(PROFILE, u); emit(); }).catch(() => {});
  }
}

let gisPromise;
function loadGis() {
  gisPromise ??= new Promise((resolve, reject) => {
    const s = Object.assign(document.createElement("script"), { src: "https://accounts.google.com/gsi/client", async: true });
    s.onload = resolve;
    s.onerror = () => { gisPromise = null; reject(new Error("Could not load Google sign-in (are you offline?).")); };
    document.head.append(s);
  });
  return gisPromise;
}

async function onCredential({ credential }, onError) {
  try {
    const { token: t, user: u } = await api("/api/auth/google", { method: "POST", body: { credential }, auth: false });
    token = t; user = u;
    await setSetting(TOKEN, t);
    await setSetting(PROFILE, u);
    emit();
  } catch (e) { onError(e.message); }
}

/** Render the official Google button into `el`. Popup mode (ux_mode: "popup"). */
export async function renderSignInButton(el, onError) {
  try {
    await loadGis();
    const gid = window.google.accounts.id;
    gid.initialize({ client_id: GOOGLE_CLIENT_ID, callback: (r) => onCredential(r, onError), ux_mode: "popup", auto_select: false });
    gid.renderButton(el, { type: "standard", theme: "outline", size: "large", text: "signin_with", shape: "pill", width: 260 });
  } catch (e) { onError(e.message); }
}

export async function signOut() {
  if (token) { try { await api("/api/auth/logout", { method: "POST", body: {} }); } catch { /* server unreachable: still sign out locally */ } }
  await clearLocalSession();
}
