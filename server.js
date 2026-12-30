"use strict";
/*
  Hub helper, the small server behind the Hub app.
  It does three jobs the phone can't do on its own:
    - diesel prices near a place, from the GOV.UK Fuel Finder scheme (needs a secret key)
    - what's on the Two-Do shopping list (Two-Do keeps its lists in a file on this droplet)
    - heart rate, oxygen and sleep from the RingConn ring, sent in by an iPhone Shortcut

  Only someone signed in to the Hub app with the SharedRota login can use it.
  Needs Node.js 12 or newer and no npm packages.

  Settings come from the environment:
    PORT=8750  HOST=127.0.0.1
    FIREBASE_PROJECT=shared-rota
    ALLOWED_ORIGINS=https://paulhessle-cyber.github.io
    TWODO_DATA=/var/lib/twodo/data.json
    FUEL_CLIENT_ID=...  FUEL_CLIENT_SECRET=...   (leave empty until you have them)
    RING_KEY=...                                 (made by install.sh)
    RING_DATA=/var/lib/hub/ring.json
*/
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const VERSION = "2.2";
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

const RING_KEY = (process.env.RING_KEY || "").trim();
const RING_DATA = process.env.RING_DATA || "/var/lib/hub/ring.json";
const RING_MAX_BODY = 64 * 1024;
const SAME_SLEEP = 3 * 3600 * 1000;         // up for less than this in the middle and it's still one sleep
const MAIN_SLEEP_MINS = 3 * 60;             // anything shorter counts as a nap
const SLEEP_FRESH = 30 * 3600 * 1000;       // long enough to cover being up all day and then a night shift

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

/* ---------- ring readings (RingConn, through Apple Health) ----------
   RingConn has no API we can use, so the iPhone sends the readings in: RingConn writes to
   Apple Health, and a Shortcut reads Health and posts it here. A Shortcut can't use the app's
   sign-in, so it has its own key, which can save readings but never read them back.
   Only the latest set is kept, and only on this droplet. */
const ring = { last: null, problem: null };

function loadRing() {
  try {
    const r = JSON.parse(fs.readFileSync(RING_DATA, "utf8"));
    if (r && num(r.at)) ring.last = r;
  } catch (e) {
    if (e.code !== "ENOENT") log("Couldn't read the saved ring readings:", e.message);
  }
}
function saveRing(r) {
  fs.mkdirSync(path.dirname(RING_DATA), { recursive: true });
  fs.writeFileSync(RING_DATA + ".tmp", JSON.stringify(r), { mode: 0o600 });
  fs.renameSync(RING_DATA + ".tmp", RING_DATA);
}

/* UK clock time, whatever time zone the droplet is set to */
const LONDON = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour12: false,
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
function londonWall(ms) { // what a UK clock shows at that moment, written as if it were UTC
  const p = {};
  LONDON.formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = parseInt(x.value, 10); });
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}
function londonDay(ms) { return new Date(londonWall(ms)).toISOString().slice(0, 10); }
function fromLondon(wall) {
  const guess = wall - (londonWall(wall) - wall);
  return wall - (londonWall(guess) - guess);
}

/* Shortcuts writes a date the way the phone shows it ("27 Dec 2026 at 23:14"), or as ISO 8601
   if you choose that. This reads both. A time with no zone is UK time. */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function phoneTime(s) {
  if (/T\d{2}:\d{2}\S*(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    return isNaN(t) ? null : t;
  }
  const clock = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m)?/i.exec(s);
  if (!clock) return null;
  let m, y, mo, d;
  if ((m = /(\d{4})-(\d{2})-(\d{2})/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/.exec(s))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})/i.exec(s))) { d = +m[1]; mo = MONTHS.indexOf(m[2].toLowerCase()) + 1; y = +m[3]; }
  else if ((m = /([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i.exec(s))) { mo = MONTHS.indexOf(m[1].toLowerCase()) + 1; d = +m[2]; y = +m[3]; }
  else return null;
  if (y < 100) y += 2000;
  let h = +clock[1];
  if (clock[4]) h = h % 12 + (/^p/i.test(clock[4]) ? 12 : 0);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || +clock[2] > 59) return null;
  return fromLondon(Date.UTC(y, mo - 1, d, h, +clock[2], +(clock[3] || 0)));
}

/* A Shortcut sends a list as text, one item per line. */
function linesOf(v) {
  if (v === null || v === undefined) return [];
  return (Array.isArray(v) ? v : String(v).split(/\r?\n/))
    .map(function (x) { return String(x).replace(/[\u00a0\u202f]/g, " ").trim(); }).filter(Boolean);
}

/* The average of the readings, or null if there aren't any. "odd" is set when most of them can't be
   real, which is what happens if the Shortcut groups them: Shortcuts then adds the readings together. */
function averageOf(v, low, high) {
  const nums = [];
  linesOf(v).forEach(function (s) {
    const m = /\d[\d,]*(?:\.\d+)?/.exec(s);
    if (m) nums.push(parseFloat(m[0].replace(/,/g, "")));
  });
  const good = nums.filter(function (n) { return n >= low && n <= high; });
  if (!nums.length) return { avg: null, odd: null };
  if (good.length < nums.length / 2) return { avg: null, odd: nums.find(function (n) { return n < low || n > high; }) };
  return { avg: Math.round(good.reduce(function (a, b) { return a + b; }, 0) / good.length * 10) / 10, odd: null };
}
function asPercent(v) { // some phones send 0.97 for 97%
  return linesOf(v).map(function (s) { const n = parseFloat(s); return n > 0 && n <= 1 ? n * 100 : s; });
}

const STAGE_CODES = ["bed", "asleep", "awake", "light", "deep", "rem"]; // Apple Health's own numbers, 0 to 5
function stageOf(s) {
  if (/^[0-5]$/.test(s)) return STAGE_CODES[+s];
  if (/awake/i.test(s)) return "awake";
  if (/bed/i.test(s)) return "bed";
  if (/rem/i.test(s)) return "rem";
  if (/deep/i.test(s)) return "deep";
  if (/core|light/i.test(s)) return "light";
  if (/asleep|unspecified/i.test(s)) return "asleep";
  return null;
}
function minutesCovered(list) { // time covered by at least one sample, so overlaps count once
  let total = 0, end = -Infinity;
  list.forEach(function (s) {
    if (s.end > end) { total += s.end - Math.max(s.start, end); end = s.end; }
  });
  return Math.round(total / 60000);
}

/* The last proper sleep. With shifts that can be a morning or an afternoon, so this looks for
   the most recent sleep of 3 hours or more rather than for a time of night. If there have only
   been naps, it's the longest one. */
function lastSleep(samples, now) {
  const sleeps = [];
  samples.filter(function (s) { return s.stage !== "bed" && s.end > s.start; })
    .sort(function (a, b) { return a.start - b.start; })
    .forEach(function (s) {
      const cur = sleeps[sleeps.length - 1];
      if (cur && s.start - cur.end < SAME_SLEEP) { cur.list.push(s); cur.end = Math.max(cur.end, s.end); }
      else sleeps.push({ end: s.end, list: [s] });
    });
  const done = [];
  sleeps.forEach(function (x) {
    const only = function (stage) { return x.list.filter(function (s) { return s.stage === stage; }); };
    const asleep = x.list.filter(function (s) { return s.stage !== "awake"; });
    if (!asleep.length) return;
    const end = Math.max.apply(null, asleep.map(function (s) { return s.end; }));
    if (now - end >= SLEEP_FRESH) return;
    done.push({ start: asleep[0].start, end: end, asleep: minutesCovered(asleep), deep: minutesCovered(only("deep")),
      rem: minutesCovered(only("rem")), light: minutesCovered(only("light")), awake: minutesCovered(only("awake")) });
  });
  if (!done.length) return null;
  const main = done.filter(function (x) { return x.asleep >= MAIN_SLEEP_MINS; });
  return main.length ? main[main.length - 1] : done.reduce(function (a, b) { return b.asleep > a.asleep ? b : a; });
}

/* The setup steps copied out as words ("heart > value") instead of the variable itself. */
function typedWords(v) {
  const l = linesOf(v);
  return l.length === 1 && (/[>\u203a]|\bvalue\b|\b(start|end) date\b/i.test(l[0]) || /^(heart|oxygen|sleep)$/i.test(l[0]));
}
function noNumbers(name, bubble, v) {
  const l = linesOf(v);
  if (!l.length || typedWords(v) || l.some(function (s) { return /\d/.test(s); })) return "";
  return "\u201c" + name + "\u201d came through as \u201c" + str(l[0], 40) + "\u201d, with no number in it. In that field, tap the " + bubble + " bubble and choose Value.";
}

/* Turns what the Shortcut sent into one set of readings. Anything wrong is explained in "note". */
function readRing(f, now) {
  const notes = [];
  const typed = [["heart", "heart"], ["oxygen", "oxygen"], ["sleepstart", "sleep start"], ["sleepend", "sleep end"], ["sleepstage", "sleep stage"]]
    .filter(function (n) { return typedWords(f[n[0]]); }).map(function (n) { return n[1]; });
  if (typed.length) {
    notes.push("Words are typed in where a variable should be: " + typed.join(", ") +
      ". Delete the words and put the variable in, so it shows as a blue bubble.");
  }
  notes.push(noNumbers("heart", "Heart", f.heart), noNumbers("oxygen", "Oxygen", f.oxygen));
  const heart = averageOf(f.heart, 25, 230);
  const oxygen = averageOf(asPercent(f.oxygen), 50, 100);
  const group = ", which can't be right. In the Shortcut, set Group By to None in Find Health Samples.";
  if (heart.odd !== null) notes.push("Heart rate came through as " + Math.round(heart.odd) + group);
  if (oxygen.odd !== null) notes.push("Oxygen came through as " + Math.round(oxygen.odd) + "%" + group);

  let sleep = null;
  const starts = linesOf(f.sleepstart), ends = linesOf(f.sleepend), stages = linesOf(f.sleepstage);
  if (typed.some(function (n) { return /^sleep/.test(n); })) {
    // already explained above
  } else if (starts.length !== ends.length || starts.length !== stages.length) {
    notes.push("Sleep didn't come through properly: " + starts.length + " start times, " + ends.length + " end times and " +
      stages.length + " stages. Check the three sleep fields in the Shortcut.");
  } else if (starts.length) {
    const samples = [];
    let odd = null;
    starts.forEach(function (s, i) {
      const a = phoneTime(s), b = phoneTime(ends[i]), stage = stageOf(stages[i]);
      if (a !== null && b !== null && stage) samples.push({ start: a, end: b, stage: stage });
      else odd = odd || (a === null ? ["sleep start", s, "Start Date"] : b === null ? ["sleep end", ends[i], "End Date"] : ["sleep stage", stages[i], "Value"]);
    });
    if (samples.length) sleep = lastSleep(samples, now);
    else notes.push("\u201c" + odd[0] + "\u201d came through as \u201c" + str(odd[1], 40) + "\u201d, which Hub can't read. In that field, tap the Sleep bubble and choose " + odd[2] + ".");
  }
  return { at: now, day: londonDay(now), heart: heart.avg, oxygen: oxygen.avg, sleep: sleep, note: notes.filter(Boolean).join(" ") };
}

/* Just after midnight there's often nothing for today yet, so hold on to the last averages rather than
   going blank. Each one remembers its own day, so the app can say when it's yesterday's. */
function keepLast(r, prev) {
  ["heart", "oxygen"].forEach(function (k) {
    r[k + "Day"] = r.day;
    if (r[k] === null && prev && typeof prev[k] === "number") {
      r[k] = prev[k];
      r[k + "Day"] = prev[k + "Day"] || prev.day;
    }
  });
  if (!r.sleep && prev && prev.sleep) r.sleep = prev.sleep;   // ringView drops it once it's too old
}

function ringView(now) {
  if (!RING_KEY) return { status: "not_configured" };
  const r = ring.last;
  if (!r) return { status: "waiting", problem: ring.problem };
  return { status: "ok", problem: ring.problem, at: r.at, day: r.day,
    heart: r.heart, heartDay: r.heartDay || r.day, oxygen: r.oxygen, oxygenDay: r.oxygenDay || r.day,
    sleep: r.sleep && now - r.sleep.end < SLEEP_FRESH ? r.sleep : null, note: r.note || "" };
}

function readBody(req, max) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on("data", function (c) {
      size += c.length;
      if (size <= max) chunks.push(c);
      else reject(new Error("too big"));
    });
    req.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}
function sameKey(a, b) {
  const h = function (s) { return crypto.createHash("sha256").update(String(s)).digest(); };
  return crypto.timingSafeEqual(h(a), h(b));
}

/* The reply's message shows up in the Shortcuts app, and the last problem shows on the Ring tile. */
async function ringReceived(req, res) {
  const refuse = function (status, message) {
    ring.problem = { at: Date.now(), message: message };
    log("Ring: " + message);
    return json(req, res, status, { ok: false, message: message });
  };
  if (!RING_KEY) return json(req, res, 503, { ok: false, message: "The ring isn't switched on yet. Run install.sh on the droplet again." });
  let sent;
  try { sent = await readBody(req, RING_MAX_BODY); }
  catch (e) { return refuse(413, "The Shortcut sent too much at once. Check that Start Date is today for heart rate and blood oxygen."); }
  let body = null;
  try { body = JSON.parse(sent); } catch (e) { /* handled below */ }
  if (!body || typeof body !== "object") return refuse(400, "The Shortcut didn't send JSON. In Get Contents of URL, set Request Body to JSON.");
  const f = Object.create(null); // "Sleep Start", "sleepStart" and "sleep start" are all the same field
  Object.keys(body).forEach(function (k) { f[k.toLowerCase().replace(/[^a-z]/g, "")] = body[k]; });
  if (!sameKey(String(f.key || "").trim(), RING_KEY)) return refuse(401, "The key in the Shortcut doesn't match. Copy it again from the Ring tile's setup steps.");

  const r = readRing(f, Date.now());
  if (r.heart === null && r.oxygen === null && !r.sleep) {
    return refuse(422, r.note || "The Shortcut ran but sent no readings. Check that RingConn is allowed to write to Apple Health and that the Shortcut is allowed to read it.");
  }
  const got = [r.heart !== null ? "heart rate" : "", r.oxygen !== null ? "oxygen" : "", r.sleep ? "sleep" : ""].filter(Boolean);
  const blank = [linesOf(f.heart).length ? "" : "heart rate", linesOf(f.oxygen).length ? "" : "oxygen"].filter(Boolean);
  keepLast(r, ring.last);
  saveRing(r);
  ring.last = r;
  ring.problem = null;
  return json(req, res, 200, { ok: true, message: "Hub has your " + got.join(", ") + "." + (r.note ? " " + r.note : "") +
    (blank.length ? " No " + blank.join(" or ") + " came through. Check that part of the Shortcut starts with Find, not Filter, and that the Health app has readings since midnight." : "") });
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
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
  if (limited(ip)) return json(req, res, 429, { error: "slow_down" });
  if (p === "/api/ring" && req.method === "POST") return ringReceived(req, res);
  if (req.method !== "GET") return json(req, res, 405, { error: "method" });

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

  if (p === "/api/ring") return json(req, res, 200, ringView(Date.now()));
  if (p === "/api/ring/setup") return json(req, res, 200, { key: RING_KEY });

  return json(req, res, 404, { error: "not_found" });
}

if (require.main === module) {
  loadRing();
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

module.exports = { verifyIdToken, stationFrom, dieselFrom, dieselNear, milesBetween, shoppingList, refreshFuel, fuel,
  phoneTime, averageOf, lastSleep, readRing, londonDay, handle };
