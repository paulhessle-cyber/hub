"use strict";
/*
  Hub helper, the small server behind the Hub app.
  It does two jobs the phone can't do on its own:
    - diesel prices near a place, from the GOV.UK Fuel Finder scheme (needs a secret key)
    - what's on the Two-Do shopping list (Two-Do keeps its lists in a file on this droplet)

  Only someone signed in to the Hub app with the SharedRota login can use it.
  Needs Node.js 12 or newer and no npm packages.

  Settings come from the environment:
    PORT=8750  HOST=127.0.0.1
    FIREBASE_PROJECT=shared-rota
    ALLOWED_ORIGINS=https://paulhessle-cyber.github.io
    TWODO_DATA=/var/lib/twodo/data.json
    FUEL_CLIENT_ID=...  FUEL_CLIENT_SECRET=...   (leave empty until you have them)
*/
const http = require("http");
const https = require("https");
const fs = require("fs");
const crypto = require("crypto");
const { URL } = require("url");

const VERSION = "1.0";
const PORT = parseInt(process.env.PORT || "8750", 10);
const HOST = process.env.HOST || "127.0.0.1";
const FIREBASE_PROJECT = process.env.FIREBASE_PROJECT || "shared-rota";
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "https://paulhessle-cyber.github.io")
  .split(",").map(function (s) { return s.trim().replace(/\/+$/, ""); }).filter(Boolean);
const TWODO_DATA = process.env.TWODO_DATA || "/var/lib/twodo/data.json";
const FUEL_BASE = (process.env.FUEL_BASE || "https://www.fuel-finder.service.gov.uk").replace(/\/+$/, "");
const FUEL_ID = (process.env.FUEL_CLIENT_ID || "").trim();
const FUEL_SECRET = (process.env.FUEL_CLIENT_SECRET || "").trim();
const FUEL_ON = !!(FUEL_ID && FUEL_SECRET);
const CERTS_URL = process.env.CERTS_URL || "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

const PRICE_EVERY = 5 * 60 * 1000;          // prices refreshed every 5 minutes
const STATIONS_EVERY = 12 * 3600 * 1000;    // station list refreshed twice a day
const BATCH_GAP = 700;                      // the API allows 100 requests a minute, one at a time
const MAX_BATCHES = 80;
const GHOST_AFTER = 14 * 24 * 3600 * 1000;  // Two-Do greys out everyday items after 14 days
const DIESEL_CODES = ["B7_STANDARD", "B7"];

function log() { console.log.apply(console, [new Date().toISOString()].concat([].slice.call(arguments))); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function num(v) { const n = typeof v === "string" ? parseFloat(v) : v; return typeof n === "number" && isFinite(n) ? n : null; }
function str(v, max) { return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max || 200) : ""; }

/* ---------- outgoing requests ---------- */
function request(url, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const lib = u.protocol === "http:" ? http : https;
    const body = opts.body ? Buffer.from(opts.body) : null;
    const headers = Object.assign({ "Accept": "application/json", "User-Agent": "hub-helper/" + VERSION }, opts.headers || {});
    if (body) headers["Content-Length"] = body.length;
    const req = lib.request(u, { method: opts.method || "GET", headers: headers, timeout: opts.timeout || 30000 }, function (res) {
      const chunks = [];
      let size = 0;
      res.on("data", function (c) {
        size += c.length;
        if (size > 40 * 1024 * 1024) { req.destroy(new Error("response too large")); return; }
        chunks.push(c);
      });
      res.on("end", function () {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json: json, text: text });
      });
    });
    req.on("timeout", function () { req.destroy(new Error("timed out")); });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------- Firebase sign-in check ----------
   The app sends the SharedRota Firebase ID token. We check Google's signature
   and that it was issued for the shared-rota project. */
let certs = { at: 0, maxAge: 0, keys: {} };
async function getCerts(force) {
  if (!force && certs.at && Date.now() - certs.at < certs.maxAge) return certs.keys;
  const r = await request(CERTS_URL);
  if (r.status !== 200 || !r.json) throw new Error("couldn't fetch Google's signing keys (" + r.status + ")");
  const m = /max-age=(\d+)/.exec(String(r.headers["cache-control"] || ""));
  certs = { at: Date.now(), maxAge: Math.max(300, m ? +m[1] : 3600) * 1000, keys: r.json };
  return certs.keys;
}
function b64url(s) { return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64"); }

async function verifyIdToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const header = JSON.parse(b64url(parts[0]).toString("utf8"));
  const claims = JSON.parse(b64url(parts[1]).toString("utf8"));
  if (header.alg !== "RS256" || !header.kid) throw new Error("bad token");
  let keys = await getCerts(false);
  if (!keys[header.kid]) keys = await getCerts(true); // Google rotates keys
  const cert = keys[header.kid];
  if (!cert) throw new Error("unknown key");
  const ok = crypto.createVerify("RSA-SHA256").update(parts[0] + "." + parts[1]).verify(cert, b64url(parts[2]));
  if (!ok) throw new Error("bad signature");
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== FIREBASE_PROJECT) throw new Error("wrong project");
  if (claims.iss !== "https://securetoken.google.com/" + FIREBASE_PROJECT) throw new Error("wrong issuer");
  if (!(claims.exp > now - 30)) throw new Error("expired");
  if (!(claims.iat <= now + 300)) throw new Error("issued in the future");
  if (!claims.sub) throw new Error("no user");
  return claims;
}

/* small cache so we don't re-check the same token on every request */
const goodTokens = new Map();
async function signedIn(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ""));
  if (!m) return null;
  const key = crypto.createHash("sha256").update(m[1]).digest("hex");
  const hit = goodTokens.get(key);
  if (hit && hit.exp * 1000 > Date.now()) return hit;
  try {
    const c = await verifyIdToken(m[1]);
    if (goodTokens.size > 200) goodTokens.clear();
    goodTokens.set(key, c);
    return c;
  } catch (e) {
    log("Sign-in check failed:", e.message);
    return null;
  }
}

/* ---------- Fuel Finder ---------- */
const fuel = {
  token: null, tokenExp: 0,
  stations: new Map(), stationsAt: 0,
  prices: new Map(), pricesAt: 0,
  busy: false, lastError: "", nextStations: 0,
};

async function fuelToken() {
  if (fuel.token && Date.now() < fuel.tokenExp) return fuel.token;
  const r = await request(FUEL_BASE + "/api/v1/oauth/generate_access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", client_id: FUEL_ID, client_secret: FUEL_SECRET }),
  });
  const d = (r.json && (r.json.data || r.json)) || {};
  if (r.status !== 200 || !d.access_token) {
    throw new Error("Fuel Finder refused the key (" + r.status + "). Check FUEL_CLIENT_ID and FUEL_CLIENT_SECRET.");
  }
  fuel.token = d.access_token;
  fuel.tokenExp = Date.now() + Math.max(120, (num(d.expires_in) || 3600) - 60) * 1000;
  return fuel.token;
}

function rowsOf(json) {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.data)) return json.data;
  if (json && Array.isArray(json.items)) return json.items;
  if (json && json.data && Array.isArray(json.data.items)) return json.data.items;
  return null;
}

/* Pages through every batch of an endpoint, one request at a time. */
async function fetchAll(path) {
  const all = [];
  for (let batch = 1; batch <= MAX_BATCHES; batch++) {
    let r = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = await fuelToken();
      r = await request(FUEL_BASE + path + "?batch-number=" + batch, { headers: { Authorization: "Bearer " + token }, timeout: 60000 });
      if (r.status === 401) { fuel.token = null; continue; }
      if (r.status === 429 || r.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
      break;
    }
    if (r.status === 404) break; // past the last batch
    if (r.status !== 200) throw new Error(path + " batch " + batch + " answered " + r.status);
    const rows = rowsOf(r.json);
    if (!rows) throw new Error(path + " batch " + batch + " wasn't a list");
    for (const row of rows) all.push(row);
    if (rows.length < 500) break;
    await sleep(BATCH_GAP);
  }
  return all;
}

function pick(obj, names) {
  for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== "") return obj[n];
  return undefined;
}

function stationFrom(row) {
  const loc = row.location || {};
  let lat = num(pick(loc, ["latitude", "lat"]));
  if (lat === null) lat = num(pick(row, ["latitude", "lat"]));
  let lon = num(pick(loc, ["longitude", "lng", "lon"]));
  if (lon === null) lon = num(pick(row, ["longitude", "lng", "lon"]));
  const id = str(pick(row, ["node_id", "site_id", "id"]), 100);
  if (!id || lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const lines = [pick(loc, ["address_line_1", "address"]), pick(loc, ["address_line_2"]), pick(loc, ["city", "town"])]
    .map(function (s) { return str(s, 80); }).filter(Boolean);
  return {
    id: id,
    name: str(pick(row, ["trading_name", "name"]), 100),
    brand: str(pick(row, ["brand_name", "brand"]), 60),
    address: lines.join(", "),
    postcode: str(pick(loc, ["postcode"]) || pick(row, ["postcode"]), 12),
    lat: lat, lon: lon,
    closed: row.permanent_closure === true || row.temporary_closure === true,
  };
}

/* Diesel price in pence, or null. A few feeds send pounds, so 1.529 becomes 152.9. */
function dieselFrom(row) {
  const list = Array.isArray(row.fuel_prices) ? row.fuel_prices : Array.isArray(row.prices) ? row.prices : [];
  for (const code of DIESEL_CODES) {
    const p = list.find(function (x) { return x && String(x.fuel_type || "").toUpperCase() === code; });
    if (!p) continue;
    let price = num(p.price);
    if (price === null) continue;
    if (price > 0 && price < 10) price *= 100;
    if (price < 50 || price > 400) continue; // obviously wrong entries
    return { price: Math.round(price * 10) / 10, updated: str(p.price_change_effective_timestamp || p.price_last_updated, 40) };
  }
  return null;
}

async function refreshFuel() {
  if (!FUEL_ON || fuel.busy) return;
  fuel.busy = true;
  try {
    if (!fuel.stations.size || Date.now() >= fuel.nextStations) {
      const rows = await fetchAll("/api/v1/pfs");
      const m = new Map();
      for (const row of rows) { const s = stationFrom(row); if (s) m.set(s.id, s); }
      if (m.size) { fuel.stations = m; fuel.stationsAt = Date.now(); }
      fuel.nextStations = Date.now() + STATIONS_EVERY;
      log("Fuel Finder: " + m.size + " forecourts loaded");
      await sleep(BATCH_GAP);
    }
    const rows = await fetchAll("/api/v1/pfs/fuel-prices");
    const m = new Map();
    for (const row of rows) {
      const id = str(pick(row, ["node_id", "site_id", "id"]), 100);
      const d = id && dieselFrom(row);
      if (d) m.set(id, d);
    }
    if (m.size) { fuel.prices = m; fuel.pricesAt = Date.now(); }
    fuel.lastError = "";
  } catch (e) {
    fuel.lastError = e.message;
    log("Fuel Finder:", e.message);
  } finally {
    fuel.busy = false;
  }
}

function milesBetween(aLat, aLon, bLat, bLon) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function dieselNear(lat, lon, miles) {
  const out = [];
  fuel.stations.forEach(function (s) {
    if (s.closed) return;
    const p = fuel.prices.get(s.id);
    if (!p) return;
    const d = milesBetween(lat, lon, s.lat, s.lon);
    if (d > miles) return;
    out.push({ name: s.name, brand: s.brand, address: s.address, postcode: s.postcode, lat: s.lat, lon: s.lon,
      miles: Math.round(d * 10) / 10, price: p.price, updated: p.updated });
  });
  // cheapest first, then nearest; every forecourt in range is listed
  out.sort(function (a, b) { return a.price - b.price || a.miles - b.miles; });
  return out;
}

/* ---------- Two-Do shopping list ---------- */
let twodoCache = { mtime: 0, data: null };
function readTwodo() {
  const st = fs.statSync(TWODO_DATA);
  if (st.mtimeMs !== twodoCache.mtime) {
    twodoCache = { mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(TWODO_DATA, "utf8")) };
  }
  return twodoCache.data;
}

/* The shopping list is a Two-Do list with "shop" in its name, otherwise the everyday (General) list. */
function shoppingList() {
  const data = readTwodo();
  const lists = data.lists || {};
  const items = data.items || {};
  let listId = "main", listName = "General";
  Object.keys(lists).forEach(function (id) {
    const l = lists[id];
    if (listId === "main" && l && l.kind !== "christmas" && /shop/i.test(l.name || "")) { listId = id; listName = l.name; }
  });
  const now = Date.now();
  const out = [];
  Object.keys(items).forEach(function (id) {
    const it = items[id];
    if (!it || it.listId !== listId || it.doneAt) return;
    const start = num(it.revivedAt) || num(it.createdAt) || now;
    if (listId === "main" && now - start >= GHOST_AFTER) return; // greyed out in Two-Do
    const text = str(it.text, 200);
    if (text) out.push({ text: text, at: start });
  });
  out.sort(function (a, b) { return b.at - a.at; });
  return { list: listName, items: out.map(function (x) { return x.text; }) };
}

/* ---------- web server ---------- */
function corsHeaders(req) {
  const origin = String(req.headers.origin || "").replace(/\/+$/, "");
  if (!ALLOWED_ORIGINS.includes(origin)) return { "Vary": "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(req, res, status, obj) {
  res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, corsHeaders(req)));
  res.end(JSON.stringify(obj));
}

const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = hits.get(ip) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; hits.set(ip, h);
  if (hits.size > 5000) hits.clear();
  return h.n > 120;
}

async function handle(req, res) {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders(req)); return res.end(); }
  if (p === "/healthz") return json(req, res, 200, { ok: true, version: VERSION });
  if (req.method !== "GET") return json(req, res, 405, { error: "method" });
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
  if (limited(ip)) return json(req, res, 429, { error: "slow_down" });

  if (p === "/api/status") {
    return json(req, res, 200, {
      version: VERSION, fuelConfigured: FUEL_ON,
      forecourts: fuel.stations.size, dieselPrices: fuel.prices.size,
      pricesAt: fuel.pricesAt || null, fuelError: fuel.lastError || null,
    });
  }

  const user = await signedIn(req);
  if (!user) return json(req, res, 401, { error: "signed_out" });

  if (p === "/api/diesel") {
    const lat = num(u.searchParams.get("lat")), lon = num(u.searchParams.get("lon"));
    const miles = Math.min(25, Math.max(1, num(u.searchParams.get("miles")) || 5));
    if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json(req, res, 400, { error: "where" });
    if (!FUEL_ON) return json(req, res, 200, { status: "not_configured" });
    if (!fuel.pricesAt || !fuel.stations.size) {
      return json(req, res, 200, { status: fuel.lastError ? "error" : "loading", message: fuel.lastError || "" });
    }
    return json(req, res, 200, {
      status: "ok", miles: miles, pricesAt: fuel.pricesAt,
      stale: Date.now() - fuel.pricesAt > 45 * 60 * 1000,
      stations: dieselNear(lat, lon, miles),
    });
  }

  if (p === "/api/shopping") {
    try {
      return json(req, res, 200, Object.assign({ status: "ok" }, shoppingList()));
    } catch (e) {
      log("Couldn't read Two-Do:", e.message);
      return json(req, res, 200, { status: "error", message: "Couldn't read the Two-Do lists" });
    }
  }

  return json(req, res, 404, { error: "not_found" });
}

if (require.main === module) {
  const server = http.createServer(function (req, res) {
    handle(req, res).catch(function (e) {
      log("Error:", e && e.stack || e);
      try { json(req, res, 500, { error: "server" }); } catch (e2) { /* already sent */ }
    });
  });
  server.listen(PORT, HOST, function () {
    log("Hub helper " + VERSION + " on http://" + HOST + ":" + PORT +
      (FUEL_ON ? " (diesel prices on)" : " (diesel prices off until the Fuel Finder keys are added)"));
  });
  if (FUEL_ON) {
    refreshFuel();
    setInterval(refreshFuel, PRICE_EVERY);
  }
  getCerts(false).catch(function (e) { log(e.message); });
}

module.exports = { verifyIdToken, stationFrom, dieselFrom, dieselNear, milesBetween, shoppingList, refreshFuel, fuel, handle };
