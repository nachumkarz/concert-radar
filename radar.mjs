#!/usr/bin/env node
// Concert Radar — finds upcoming shows near home for the artists in your Spotify.
// Zero dependencies. Node 18+.
//
//   node radar.mjs                         run once: update docs/shows.json + state/, write out/email.*
//   node radar.mjs check                   test every key and setting, and say exactly what to fix
//   node radar.mjs exchange <code> <uri>   swap a Spotify auth code for a refresh token (setup fallback)
//
// Env: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN, TICKETMASTER_KEY,
//      LASTFM_KEY (optional), SEATGEEK_CLIENT_ID (optional)

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

// ───────────────────────── geometry ─────────────────────────
const EARTH_MI = 3958.8;
const rad = (d) => (d * Math.PI) / 180;

export function haversineMiles(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const B32 = '0123456789bcdefghjkmnpqrstuvwxyz';
export function geohash(lat, lon, precision = 9) {
  let latR = [-90, 90], lonR = [-180, 180], hash = '', bit = 0, ch = 0, even = true;
  while (hash.length < precision) {
    const r = even ? lonR : latR;
    const v = even ? lon : lat;
    const mid = (r[0] + r[1]) / 2;
    if (v >= mid) { ch = (ch << 1) | 1; r[0] = mid; } else { ch <<= 1; r[1] = mid; }
    even = !even;
    if (++bit === 5) { hash += B32[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

// ───────────────────────── helpers ─────────────────────────
export function normalizeName(s = '') {
  return s
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, '');
}

export function parsePlaylistId(s = '') {
  const m = String(s).match(/playlist[/:]([A-Za-z0-9]{10,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9]{10,}$/.test(s) ? s : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** YYYY-MM-DD for `date` in a given IANA zone */
export function dateInZone(date, tz = 'America/Los_Angeles') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
export function daysBetween(fromYMD, toYMD) {
  const p = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((p(toYMD) - p(fromYMD)) / 86400000);
}
const tmDate = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** "Fri, Jan 8 · 10:00 AM" for an ISO instant, shown in the given zone */
export function fmtWhen(iso, tz = 'America/Los_Angeles') {
  const d = new Date(iso);
  if (Number.isNaN(+d)) return '';
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: tz });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
  return `${day} · ${time}`;
}

/** Rough drive time from straight-line miles: roads ≈ 1.2× longer; city streets, then arterials, then freeway. An estimate, not routing. */
export function driveMinutes(miles) {
  const road = miles * 1.2;
  const a = Math.min(road, 4), b = Math.min(Math.max(road - 4, 0), 16), c = Math.max(road - 20, 0);
  return Math.round((a / 25 + b / 45 + c / 65) * 60);
}
export function fmtDrive(miles) {
  const m = driveMinutes(miles);
  if (m < 60) return `~${Math.max(5, Math.round(m / 5) * 5)} min drive`;
  const h = Math.floor(m / 60), r = Math.round((m % 60) / 15) * 15;
  return r === 60 ? `~${h + 1} h drive` : r ? `~${h} h ${r} min drive` : `~${h} h drive`;
}

/** Google Calendar "add event" link (no account data needed; opens a pre-filled event). */
export function calendarUrl(s) {
  if (!s.localDate) return null;
  const ymd = s.localDate.replace(/-/g, '');
  let dates;
  if (s.localTime) {
    const [h, m] = s.localTime.split(':').map(Number);
    const start = `${ymd}T${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}00`;
    const endD = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8), h + 3, m));
    const end = endD.toISOString().replace(/[-:]/g, '').slice(0, 15);
    dates = `${start}/${end}`;
  } else {
    const n = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + 1));
    dates = `${ymd}/${n.toISOString().slice(0, 10).replace(/-/g, '')}`;
  }
  const who = (s.artists || []).map((a) => a.name).join(', ') || s.name;
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: s.festival && s.name ? s.name : who,
    dates,
    ctz: s.timezone || 'America/Los_Angeles',
    location: [s.venue?.name, s.venue?.city, s.venue?.state].filter(Boolean).join(', '),
    details: [who, s.url ? `Tickets: ${s.url}` : ''].filter(Boolean).join('\n'),
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

/** JSON HTTP client with retry on 429/5xx. */
export function makeHttp({ fetchImpl = fetch, delay = sleep, log = () => {}, minGapMs = 0 } = {}) {
  let calls = 0, last = 0;
  async function json(url, opts = {}, tries = 4) {
    for (let attempt = 1; ; attempt++) {
      if (minGapMs) { const wait = last + minGapMs - Date.now(); if (wait > 0) await delay(wait); last = Date.now(); }
      calls++;
      const res = await fetchImpl(url, opts);
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= tries) throw httpError(res, url, await safeText(res));
        const ra = Number(res.headers?.get?.('retry-after')) || 0;
        const wait = ra ? ra * 1000 : 1000 * 2 ** attempt;
        log(`  ↻ ${res.status} — retrying in ${Math.round(wait / 1000)}s`);
        await delay(wait);
        continue;
      }
      if (!res.ok) throw httpError(res, url, await safeText(res));
      return res.status === 204 ? null : res.json();
    }
  }
  json.calls = () => calls;
  return json;
}
async function safeText(res) { try { return (await res.text()).slice(0, 300); } catch { return ''; } }
function httpError(res, url, body) {
  const e = new Error(`HTTP ${res.status} ${url.replace(/(apikey|api_key|client_id)=[^&]+/g, '$1=***')} ${body}`);
  e.body = body;
  e.status = res.status;
  return e;
}

// ───────────────────────── Spotify ─────────────────────────
const SP = 'https://api.spotify.com/v1';

export async function spotifyToken(env, http) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: env.SPOTIFY_REFRESH_TOKEN });
  const auth = Buffer.from(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const d = await http('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  return d;
}
export const SPOTIFY_SCOPES = ['user-top-read', 'user-follow-read', 'user-library-read', 'playlist-read-private', 'playlist-read-collaborative'];

export async function exchangeCode(env, code, redirectUri, http) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const auth = Buffer.from(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
  return http('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
}

const RANGE_WEIGHT = { short_term: 3, medium_term: 2.5, long_term: 2 };
const RANGE_LABEL = { short_term: 'Top artists · last 4 weeks', medium_term: 'Top artists · last 6 months', long_term: 'Top artists · all time' };

/** Returns favorites sorted by score: [{key,name,spotifyId,score,tracks,sources:{label:n}}] */
export async function collectFavorites(token, config, http, log = () => {}) {
  const map = new Map();
  const h = { headers: { Authorization: `Bearer ${token}` } };
  const add = (name, id, pts, label, isTrack) => {
    const key = normalizeName(name);
    if (!key) return;
    const a = map.get(key) || { key, name, spotifyId: id, score: 0, tracks: 0, sources: {} };
    a.score += pts;
    if (isTrack) a.tracks++;
    a.sources[label] = (a.sources[label] || 0) + 1;
    map.set(key, a);
  };

  if (config.topArtists?.enabled !== false) {
    for (const range of config.topArtists?.ranges || ['medium_term']) {
      try {
        const d = await http(`${SP}/me/top/artists?time_range=${range}&limit=50`, h);
        const items = d?.items || [];
        items.forEach((a, i) => add(a.name, a.id, (RANGE_WEIGHT[range] || 2) * (1 - i / 50) + 1, RANGE_LABEL[range] || range));
        log(`Spotify top artists (${range}): ${items.length}`);
      } catch (e) { log(`⚠ top artists ${range}: ${e.message}`); }
    }
  }

  for (const raw of config.playlists || []) {
    const pid = parsePlaylistId(raw);
    if (!pid) { if (!/PASTE/.test(raw)) log(`⚠ not a playlist link/id: ${raw}`); continue; }
    let label = `Playlist ${pid}`;
    try {
      const meta = await http(`${SP}/playlists/${pid}?fields=name`, h);
      if (meta?.name) label = `Playlist · ${meta.name}`;
    } catch { /* name is cosmetic */ }
    try {
      let url = `${SP}/playlists/${pid}/items?limit=50`, n = 0;
      while (url) {
        const d = await http(url, h);
        for (const e of d?.items || []) {
          const t = e.item ?? e.track;
          if (!t || t.is_local || (t.type && t.type !== 'track')) continue;
          (t.artists || []).forEach((a, i) => add(a.name, a.id, i === 0 ? 1 : 0.5, label, true));
          n++;
        }
        url = d?.next || null;
      }
      log(`${label}: ${n} tracks`);
    } catch (e) {
      log(e.status === 403 || e.status === 404
        ? `⚠ ${label}: Spotify refused (${e.status}). The playlist is private, deleted, or not visible to your account. Open it in Spotify to confirm you can see it, or copy its songs into a playlist of your own.`
        : `⚠ ${label}: ${e.message}`);
    }
  }

  const scopeHint = (e, what, scope) => log(e.status === 403 || e.status === 401
    ? `⚠ ${what}: Spotify refused (${e.status}). Reconnect Spotify on the Setup tab so it can grant "${scope}".`
    : `⚠ ${what}: ${e.message}`);

  if (config.followedArtists?.enabled !== false) {
    try {
      let url = `${SP}/me/following?type=artist&limit=50`, n = 0;
      while (url) {
        const d = await http(url, h);
        for (const a of d?.artists?.items || []) { add(a.name, a.id, 2.5, 'Followed on Spotify'); n++; }
        url = d?.artists?.next || null;
      }
      log(`Followed artists: ${n}`);
    } catch (e) { scopeHint(e, 'followed artists', 'user-follow-read'); }
  }

  if (config.likedSongs?.enabled !== false) {
    const max = config.likedSongs?.maxTracks ?? 2000;
    try {
      let url = `${SP}/me/tracks?limit=50`, n = 0;
      while (url && n < max) {
        const d = await http(url, h);
        for (const e of d?.items || []) {
          const t = e.track ?? e.item;
          if (!t || t.is_local) continue;
          (t.artists || []).forEach((a, i) => add(a.name, a.id, i === 0 ? 1 : 0.5, 'Liked songs', true));
          n++;
        }
        url = d?.next || null;
      }
      log(`Liked songs: ${n}`);
    } catch (e) { scopeHint(e, 'liked songs', 'user-library-read'); }
  }

  for (const name of config.extraArtists || []) add(name, null, 3, 'Added by you');

  const muted = new Set((config.muteArtists || []).map(normalizeName));
  const all = [...map.values()].filter((a) => !muted.has(a.key)).sort((a, b) => b.score - a.score);
  const cap = config.maxArtists ?? 400;
  if (all.length > cap) log(`Tracking your top ${cap} of ${all.length} artists (raise "maxArtists" in config.json to track more)`);
  return all.slice(0, cap);
}

// ───────────────────────── Last.fm similar artists ─────────────────────────
export async function collectSimilar(favorites, config, env, http, log = () => {}) {
  const cfg = config.similarArtists || {};
  if (cfg.enabled === false) return [];
  if (!env.LASTFM_KEY) { log('Similar artists: skipped (no LASTFM_KEY)'); return []; }
  const favKeys = new Set([...favorites.map((f) => f.key), ...(config.muteArtists || []).map(normalizeName)]);
  const seeds = favorites.slice(0, cfg.seedCount ?? 25);
  const per = cfg.perArtist ?? 3;
  const cand = new Map();
  for (const seed of seeds) {
    try {
      const url = `https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&artist=${encodeURIComponent(seed.name)}&limit=${per * 4}&autocorrect=1&api_key=${env.LASTFM_KEY}&format=json`;
      const d = await http(url);
      const list = (d?.similarartists?.artist || []).filter((s) => !favKeys.has(normalizeName(s.name))).slice(0, per);
      for (const s of list) {
        const key = normalizeName(s.name);
        const c = cand.get(key) || { key, name: s.name, score: 0, because: [] };
        c.score += Number(s.match) || 0.5;
        if (!c.because.includes(seed.name)) c.because.push(seed.name);
        cand.set(key, c);
      }
    } catch (e) { log(`⚠ similar to ${seed.name}: ${e.message}`); }
  }
  const out = [...cand.values()].sort((a, b) => b.score - a.score).slice(0, cfg.maxTotal ?? 60);
  log(`Similar artists: ${out.length}`);
  return out;
}

// ───────────────────────── Ticketmaster ─────────────────────────
const TM = 'https://app.ticketmaster.com/discovery/v2';
const RECHECK_MISS_DAYS = 21;

export async function resolveAttraction(artist, cache, env, http, now) {
  const hit = cache[artist.key];
  if (hit && (hit.id || daysBetween(hit.checked, dateInZone(now)) < RECHECK_MISS_DAYS)) return hit.id ? hit : null;
  const d = await http(`${TM}/attractions.json?keyword=${encodeURIComponent(artist.name)}&classificationName=music&size=10&apikey=${env.TICKETMASTER_KEY}`);
  const exact = (d?._embedded?.attractions || [])
    .filter((a) => normalizeName(a.name) === artist.key)
    .sort((a, b) => (b.upcomingEvents?._total || 0) - (a.upcomingEvents?._total || 0));
  const rec = exact[0] ? { id: exact[0].id, name: exact[0].name, checked: dateInZone(now) } : { id: null, checked: dateInZone(now) };
  cache[artist.key] = rec;
  return rec.id ? rec : null;
}

export async function fetchEvents(attractionId, config, env, http, now) {
  const end = new Date(now); end.setMonth(end.getMonth() + (config.monthsAhead || 12));
  const q = new URLSearchParams({
    attractionId,
    geoPoint: geohash(config.home.lat, config.home.lon, 9),
    radius: String(Math.ceil(config.maxRadiusMiles * 1.1)), // small cushion; exact filter happens locally
    unit: 'miles',
    startDateTime: tmDate(now),
    endDateTime: tmDate(end),
    sort: 'date,asc',
    size: '100',
    apikey: env.TICKETMASTER_KEY,
  });
  const d = await http(`${TM}/events.json?${q}`);
  return d?._embedded?.events || [];
}

export function parseEvent(ev, home) {
  const v = ev._embedded?.venues?.[0];
  const lat = Number(v?.location?.latitude), lon = Number(v?.location?.longitude);
  if (!v || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const status = ev.dates?.status?.code || 'onsale';
  if (/cancel/i.test(status)) return null;
  const attractions = ev._embedded?.attractions || [];
  const cls = ev.classifications || [];
  const clsText = cls.map((c) => [c.genre?.name, c.subGenre?.name, c.type?.name, c.subType?.name].join(' ')).join(' ');
  const festival = /festival/i.test(clsText) || /\bfest(ival)?\b/i.test(ev.name || '') || attractions.length >= 5;
  const pr = ev.priceRanges || [];
  const price = pr.length
    ? { min: Math.min(...pr.map((p) => p.min ?? Infinity)), max: Math.max(...pr.map((p) => p.max ?? 0)), currency: pr[0].currency || 'USD' }
    : null;
  if (price && !Number.isFinite(price.min)) price.min = price.max;
  const loc = { lat, lon };
  const genre = cls[0]?.genre?.name && cls[0].genre.name !== 'Undefined' ? cls[0].genre.name : null;
  return {
    id: ev.id,
    name: ev.name,
    url: ev.url || null,
    localDate: ev.dates?.start?.localDate || null,
    localTime: ev.dates?.start?.timeTBA ? null : ev.dates?.start?.localTime || null,
    dateTime: ev.dates?.start?.dateTime || null,
    status,
    venue: { id: v.id, name: v.name, city: v.city?.name || '', state: v.state?.stateCode || '', lat, lon },
    distance: Math.round(haversineMiles(home, loc) * 10) / 10,
    bearing: Math.round(bearingDeg(home, loc)),
    festival,
    genre,
    lineup: attractions.map((a) => a.name),
    price,
    timezone: ev.dates?.timezone || null,
    source: 'ticketmaster',
    sales: parseSales(ev.sales),
  };
}

function parseSales(sales) {
  if (!sales) return null;
  const pub = sales.public && !sales.public.startTBD ? sales.public.startDateTime || null : null;
  const presales = (sales.presales || [])
    .filter((p) => p.startDateTime)
    .map((p) => ({ name: p.name || 'Presale', start: p.startDateTime, end: p.endDateTime || null }))
    .sort((a, b) => a.start.localeCompare(b.start))
    .slice(0, 6);
  return pub || presales.length ? { publicStart: pub, presales } : null;
}

const NOT_THE_ARTIST = /tribute|salute to|celebrating|the music of|songs of|performed by|experience|\bvs\.?\b|karaoke|brunch|dance party|night$|drag/i;

/** Fallback for artists Ticketmaster has no artist page for: search event titles and lineups by name. */
export async function keywordEvents(artist, config, env, http, now) {
  const end = new Date(now); end.setMonth(end.getMonth() + (config.monthsAhead || 12));
  const q = new URLSearchParams({
    keyword: artist.name,
    classificationName: 'music',
    geoPoint: geohash(config.home.lat, config.home.lon, 9),
    radius: String(Math.ceil(config.maxRadiusMiles * 1.1)),
    unit: 'miles',
    startDateTime: tmDate(now),
    endDateTime: tmDate(end),
    sort: 'date,asc',
    size: '50',
    apikey: env.TICKETMASTER_KEY,
  });
  const d = await http(`${TM}/events.json?${q}`);
  return (d?._embedded?.events || []).filter((ev) => {
    const lineup = (ev._embedded?.attractions || []).map((a) => normalizeName(a.name));
    if (lineup.includes(artist.key)) return true;
    const title = ev.name || '';
    if (NOT_THE_ARTIST.test(title)) return false;
    const head = normalizeName(title.split(/\s+[-–—:|]\s+|\s+with\s+|\s+w\/\s*|,/i)[0]);
    return head === artist.key;
  });
}

// ───────────────────────── SeatGeek (optional second source) ─────────────────────────
const SG = 'https://api.seatgeek.com/2';

export async function resolvePerformer(artist, cache, env, http, now) {
  const hit = cache[artist.key];
  if (hit && (hit.id || daysBetween(hit.checked, dateInZone(now)) < RECHECK_MISS_DAYS)) return hit.id ? hit : null;
  const d = await http(`${SG}/performers?q=${encodeURIComponent(artist.name)}&per_page=10&client_id=${env.SEATGEEK_CLIENT_ID}`);
  const exact = (d?.performers || [])
    .filter((p) => normalizeName(p.name) === artist.key && (!p.type || /band|music|concert/i.test(p.type)))
    .sort((a, b) => (b.score || 0) - (a.score || 0));
  const rec = exact[0] ? { id: exact[0].id, name: exact[0].name, checked: dateInZone(now) } : { id: null, checked: dateInZone(now) };
  cache[artist.key] = rec;
  return rec.id ? rec : null;
}

export async function seatgeekEvents(performerId, config, env, http) {
  const q = new URLSearchParams({
    'performers.id': String(performerId),
    lat: String(config.home.lat), lon: String(config.home.lon),
    range: `${Math.ceil(config.maxRadiusMiles * 1.1)}mi`,
    per_page: '50', sort: 'datetime_local.asc',
    client_id: env.SEATGEEK_CLIENT_ID,
  });
  const d = await http(`${SG}/events?${q}`);
  return d?.events || [];
}

export function parseSeatgeek(ev, home) {
  const v = ev.venue;
  const lat = Number(v?.location?.lat), lon = Number(v?.location?.lon);
  if (!v || !Number.isFinite(lat) || !Number.isFinite(lon) || !ev.datetime_local) return null;
  const [date, time] = ev.datetime_local.split('T');
  const lo = ev.stats?.lowest_price, hi = ev.stats?.highest_price;
  const loc = { lat, lon };
  const performers = ev.performers || [];
  return {
    id: `sg-${ev.id}`,
    name: ev.short_title || ev.title,
    url: ev.url || null,
    localDate: date,
    localTime: ev.time_tbd || ev.datetime_tbd ? null : time || null,
    dateTime: ev.datetime_utc ? `${ev.datetime_utc}Z` : null,
    status: 'onsale',
    venue: { id: `sg-${v.id}`, name: v.name, city: v.city || '', state: v.state || '', lat, lon },
    distance: Math.round(haversineMiles(home, loc) * 10) / 10,
    bearing: Math.round(bearingDeg(home, loc)),
    festival: /festival/i.test(ev.type || '') || performers.length >= 5,
    genre: null,
    lineup: performers.map((p) => p.name),
    price: Number.isFinite(lo) && lo > 0 ? { min: lo, max: Number.isFinite(hi) && hi > 0 ? hi : lo, currency: 'USD', resale: true } : null,
    timezone: v.timezone || null,
    source: 'seatgeek',
    sales: null,
  };
}

/** Same show listed twice (two sources, or two listings on one)? Same day, same place, at least one artist in common. */
export function sameShow(a, b) {
  if (a.localDate !== b.localDate) return false;
  const near = haversineMiles(a.venue, b.venue) < 0.6 || normalizeName(a.venue.name) === normalizeName(b.venue.name);
  if (!near) return false;
  const names = new Set(a.artists.map((x) => normalizeName(x.name)));
  return b.artists.some((x) => names.has(normalizeName(x.name)));
}

// ───────────────────────── diff / alerts ─────────────────────────
export function diffShows(shows, seen, config, now) {
  seen.events ||= {};
  const today = dateInZone(now);
  const firstRun = !seen.initialized;
  const alertR = config.alertRadiusMiles ?? 60;
  const remDays = config.reminderDays ?? 14;
  const newShows = [], reminders = [], onsales = [], presales = [];
  const windowH = config.onsaleAlertHours ?? 48;
  const hoursUntil = (iso) => (Date.parse(iso) - now.getTime()) / 36e5;
  const alertable = (s) => s.distance <= alertR || s.tier === 'favorite';

  for (const s of shows) {
    let rec = seen.events[s.id];
    const isNew = !rec;
    // shows found on the very first scan aren't "new" — they were already announced
    if (isNew) { rec = seen.events[s.id] = { firstSeen: firstRun ? null : now.toISOString(), localDate: s.localDate }; }
    s.firstSeen = rec.firstSeen;
    const until = s.localDate ? daysBetween(today, s.localDate) : 999;
    const soon = s.distance <= alertR && until >= 0 && until <= remDays;
    if (isNew && !firstRun) newShows.push(s);
    if (soon && !rec.reminded) {
      rec.reminded = true;
      if (!isNew && !firstRun) reminders.push(s);
    }
    // tickets about to go on sale (public sale, or a presale) — time-sensitive, alerted once each
    if (windowH > 0 && s.sales && alertable(s)) {
      const pub = s.sales.publicStart;
      if (pub && !rec.onsaleAlerted) {
        const h = hoursUntil(pub);
        if (h > 0 && h <= windowH) { rec.onsaleAlerted = true; onsales.push(s); }
      }
      for (const p of s.sales.presales || []) {
        const h = hoursUntil(p.start);
        const done = rec.presalesAlerted || [];
        if (h > 0 && h <= windowH && !done.includes(p.start)) {
          rec.presalesAlerted = [...done, p.start];
          if (!presales.includes(s)) presales.push(s);
        }
      }
    }
  }
  // forget past events
  for (const [id, rec] of Object.entries(seen.events)) {
    if (rec.localDate && daysBetween(rec.localDate, today) > 1) delete seen.events[id];
  }
  seen.initialized = true;
  seen.lastRun = now.toISOString();
  return { firstRun, newShows, reminders, onsales, presales };
}

// ───────────────────────── email ─────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function fmtDate(s) {
  if (!s.localDate) return 'Date TBA';
  const [y, m, d] = s.localDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (!s.localTime) return day;
  const [hh, mm] = s.localTime.split(':').map(Number);
  return `${day} · ${((hh + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
}
export function fmtPrice(p) {
  if (!p) return '';
  const f = (n) => `$${Math.round(n)}`;
  return p.min === p.max ? f(p.min) : `${f(p.min)}–${f(p.max)}`;
}

function saleLines(s, now) {
  if (!s.sales) return [];
  const out = [];
  const tz = s.timezone || 'America/Los_Angeles';
  for (const p of s.sales.presales || []) if (Date.parse(p.start) > now) out.push(`${p.name}: ${fmtWhen(p.start, tz)}`);
  if (s.sales.publicStart && Date.parse(s.sales.publicStart) > now) out.push(`On sale to everyone: ${fmtWhen(s.sales.publicStart, tz)}`);
  return out.slice(0, 4);
}

function showRow(s, now = Date.now()) {
  const who = s.artists.map((a) => a.name).join(', ');
  const cal = calendarUrl(s);
  const sales = saleLines(s, now);
  const tags = [
    s.tier === 'similar' ? `<span style="background:#2b2350;color:#c9b8ff;padding:2px 6px;border-radius:4px;font-size:11px">SIMILAR · you like ${esc(s.because.slice(0, 2).join(', '))}</span>` : '',
    s.festival ? `<span style="background:#3d2a12;color:#ffc46b;padding:2px 6px;border-radius:4px;font-size:11px">FESTIVAL</span>` : '',
    /resched|postpon/i.test(s.status) ? `<span style="background:#3a1616;color:#ff9a9a;padding:2px 6px;border-radius:4px;font-size:11px">${esc(s.status.toUpperCase())}</span>` : '',
  ].filter(Boolean).join(' ');
  return `<tr><td style="padding:12px 0;border-bottom:1px solid #22303c">
  <div style="font-size:16px;font-weight:700;color:#e8fff4">${esc(who)}</div>
  ${s.name && normalizeName(s.name) !== normalizeName(who) ? `<div style="font-size:13px;color:#9fb3c0">${esc(s.name)}</div>` : ''}
  <div style="font-size:13px;color:#cfe3ec;margin-top:4px">${esc(fmtDate(s))} — ${esc(s.venue.name)}, ${esc(s.venue.city)}</div>
  <div style="font-size:13px;color:#4ef0a5;margin-top:2px">${s.distance} mi · ${esc(fmtDrive(s.distance))}${s.price ? ` · ${s.price.resale ? 'from ' : ''}${fmtPrice(s.price)}` : ''}</div>
  ${sales.map((l) => `<div style="font-size:13px;color:#ffc46b;margin-top:3px">🎟 ${esc(l)}</div>`).join('')}
  <div style="font-size:13px;margin-top:6px">${s.url ? `<a href="${esc(s.url)}" style="color:#4ef0a5;font-weight:700">Tickets</a>` : ''}${s.url && cal ? ' &nbsp;·&nbsp; ' : ''}${cal ? `<a href="${esc(cal)}" style="color:#9fb3c0">Add to calendar</a>` : ''}</div>
  ${tags ? `<div style="margin-top:6px">${tags}</div>` : ''}
</td></tr>`;
}

export function buildEmail({ firstRun, newShows, reminders, onsales = [], presales = [], shows, config, pageUrl, notices = [], digest = null, now = new Date() }) {
  const alertR = config.alertRadiusMiles ?? 60;
  const home = config.home.name;
  const byFav = (a, b) => (a.tier === b.tier ? (a.localDate || '').localeCompare(b.localDate || '') : a.tier === 'favorite' ? -1 : 1);
  const sections = [];
  let subject = '', send = false;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  if (firstRun) {
    const near = shows.filter((s) => s.distance <= alertR).sort(byFav);
    send = shows.length > 0;
    subject = `🎸 Concert Radar is live: ${plural(near.length, 'show')} within ${alertR} mi of ${home}`;
    sections.push([`Upcoming within ${alertR} mi`, near]);
    const far = shows.filter((s) => s.distance > alertR && s.tier === 'favorite');
    if (far.length) sections.push([`Worth the drive (${alertR}–${config.maxRadiusMiles} mi)`, far]);
  } else {
    const fresh = new Set(newShows.map((s) => s.id));
    const nearNew = newShows.filter((s) => s.distance <= alertR).sort(byFav);
    const farNew = newShows.filter((s) => s.distance > alertR && s.tier === 'favorite').sort(byFav);
    // a show that is both brand new and about to go on sale is listed once, under "new", with its sale times
    const saleSoon = [...new Set([...presales, ...onsales])].filter((s) => !fresh.has(s.id)).sort(byFav);
    send = nearNew.length + farNew.length + reminders.length + saleSoon.length > 0;
    if (saleSoon.length) sections.push(['Tickets go on sale soon', saleSoon]);
    if (nearNew.length) sections.push([digest ? `New this week near ${home}` : `Just announced near ${home}`, nearNew]);
    if (reminders.length) sections.push([`Coming up in the next ${config.reminderDays ?? 14} days`, [...reminders].sort(byFav)]);
    if (farNew.length) sections.push([`New — worth the drive`, farNew]);
    const total = nearNew.length + farNew.length;
    const names = [...new Set([...nearNew, ...farNew].map((s) => s.artists[0].name))];
    const lead = saleSoon[0] || reminders[0];
    if (digest) subject = `🎸 Your week in shows: ${plural(total, 'new show')}, ${reminders.length} coming up`;
    else if (saleSoon.length && !total) subject = `🎟 On sale soon: ${saleSoon[0].artists[0].name}${saleSoon.length > 1 ? ` +${saleSoon.length - 1}` : ''}`;
    else if (total) subject = `🎸 ${plural(total, 'new show')}: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`;
    else subject = lead ? `⏰ Coming up: ${lead.artists[0].name} — ${fmtDate(lead)}` : 'Concert Radar';
  }
  if (notices.length) {
    if (!send) subject = '⚠️ Concert Radar: reconnect Spotify';
    send = true;
  }

  const nowMs = now.getTime();
  const body = sections.filter(([, l]) => l.length).map(([title, list]) => `
<h2 style="font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#4ef0a5;margin:28px 0 4px">${esc(title)}</h2>
<table width="100%" cellspacing="0" cellpadding="0">${list.map((s) => showRow(s, nowMs)).join('')}</table>`).join('');

  const sourceNames = ['Spotify', 'Ticketmaster', ...(shows.some((s) => s.source === 'seatgeek' || s.altUrl) ? ['SeatGeek'] : []), ...(config.similarArtists?.enabled !== false ? ['Last.fm'] : [])];
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#0b1117;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:600px;margin:0 auto;padding:24px 20px;color:#cfe3ec">
<div style="font-size:12px;letter-spacing:.2em;color:#4ef0a5">◉ CONCERT RADAR</div>
<div style="font-size:22px;font-weight:800;color:#fff;margin-top:6px">${esc(subject.replace(/^\S+\s/, ''))}</div>
${notices.map((n) => `<div style="margin-top:16px;padding:12px 14px;border-radius:8px;background:#2a1c0c;border:1px solid #6b4a1f;color:#ffd7a8;font-size:14px;line-height:1.45">⚠️ ${esc(n)}</div>`).join('')}
${body}
${pageUrl ? `<p style="margin-top:28px"><a href="${esc(pageUrl)}" style="background:#4ef0a5;color:#0b1117;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700">Open the radar</a></p>` : ''}
<p style="font-size:11px;color:#5d7380;margin-top:24px">Distances are straight-line from ${esc(home)}; drive times are rough estimates without traffic. Data: ${sourceNames.join(', ')}.</p>
</div></body></html>`;

  const text = notices.map((n) => `⚠ ${n}\n\n`).join('') + sections.filter(([, l]) => l.length).map(([t, l]) =>
    `${t.toUpperCase()}\n` + l.map((s) => [
      `• ${s.artists.map((a) => a.name).join(', ')} — ${fmtDate(s)} — ${s.venue.name}, ${s.venue.city} (${s.distance} mi, ${fmtDrive(s.distance)})${s.price ? ' ' + fmtPrice(s.price) : ''}`,
      ...saleLines(s, nowMs).map((x) => `  ${x}`),
      `  ${s.url || ''}`,
    ].join('\n')).join('\n')
  ).join('\n\n');

  return { send, subject, html, text };
}

// ───────────────────────── orchestration ─────────────────────────
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const weekdayOf = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]; };

export async function run({ config, env, state, fetchImpl = fetch, delay = sleep, now = new Date(), log = console.log, minGapMs = 220 }) {
  const http = makeHttp({ fetchImpl, delay, log, minGapMs });
  for (const k of ['SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'SPOTIFY_REFRESH_TOKEN', 'TICKETMASTER_KEY']) {
    if (!env[k]) throw new Error(`Missing env ${k}`);
  }
  const home = { lat: config.home.lat, lon: config.home.lon };

  const seen = state.seen || {};
  const today = dateInZone(now);
  const notices = [];

  // Spotify refresh tokens expire 6 months after you authorize (since July 2026).
  // Track when we first saw this token so we can warn ahead of time.
  const tokenHash = createHash('sha256').update(env.SPOTIFY_REFRESH_TOKEN).digest('hex').slice(0, 16);
  if (seen.spotify?.tokenHash !== tokenHash) seen.spotify = { tokenHash, since: today };
  const tokenAge = daysBetween(seen.spotify.since, today);

  log('→ Spotify');
  let favorites = [];
  try {
    const tok = await spotifyToken(env, http);
    favorites = await collectFavorites(tok.access_token, config, http, log);
  } catch (e) {
    if (!/invalid_grant|invalid_client/.test(e.message)) throw e;
    log(`⚠ Spotify login expired or revoked: ${e.message}`);
    seen.spotify.expired = true;
  }
  if (favorites.length) {
    seen.spotify.expired = false;
    seen.artistCache = favorites.map(({ key, name, score, tracks, sources }) => ({ key, name, score, tracks, sources }));
  } else if (seen.artistCache?.length) {
    const muted = new Set((config.muteArtists || []).map(normalizeName));
    favorites = seen.artistCache.filter((a) => !muted.has(a.key));
    log(`Using last known artist list (${favorites.length})`);
  } else {
    throw new Error('No artists from Spotify and no saved list — check the Spotify secrets, playlists and scopes.');
  }
  const daysLeft = 182 - tokenAge;
  const warnDue = !seen.spotify.lastWarned || daysBetween(seen.spotify.lastWarned, today) >= 7;
  if (seen.spotify.expired) {
    notices.push('Your Spotify connection expired (Spotify requires reconnecting every 6 months). Shows are still being checked using your last-known artists. Open the radar → Setup → Connect Spotify, then update the SPOTIFY_REFRESH_TOKEN secret.');
  } else if (daysLeft <= 16) {
    notices.push(`Your Spotify connection expires in about ${Math.max(0, daysLeft)} days (Spotify requires reconnecting every 6 months). Open the radar → Setup → Connect Spotify, then update the SPOTIFY_REFRESH_TOKEN secret.`);
  }
  const emailNotices = notices.length && warnDue ? notices : [];
  if (emailNotices.length) seen.spotify.lastWarned = today;
  log(`Favorites: ${favorites.length}`);

  log('→ Last.fm');
  const similar = await collectSimilar(favorites, config, env, http, log);

  const tracked = [
    ...favorites.map((a) => ({ ...a, tier: 'favorite' })),
    ...similar.map((a) => ({ ...a, tier: 'similar' })),
  ];
  const found = []; // one entry per (listing, artist)
  const counts = { ticketmaster: 0, titleSearch: 0, seatgeek: 0 };
  const take = (s, a, via) => {
    if (!s || s.distance > config.maxRadiusMiles) return;
    if (s.localDate && daysBetween(today, s.localDate) < 0) return; // already happened
    found.push({ s, a, via });
  };

  log('→ Ticketmaster');
  const cache = state.attractions || {};
  let matched = 0;
  let fallbackLeft = config.titleSearchFallback ?? 40;
  for (const a of tracked) {
    try {
      const att = await resolveAttraction(a, cache, env, http, now);
      a.tmMatched = !!att;
      if (att) {
        matched++;
        for (const ev of await fetchEvents(att.id, config, env, http, now)) take(parseEvent(ev, home), a, 'ticketmaster');
      } else if (a.tier === 'favorite' && fallbackLeft > 0) {
        fallbackLeft--;
        for (const ev of await keywordEvents(a, config, env, http, now)) take(parseEvent(ev, home), a, 'titleSearch');
      }
    } catch (e) {
      if (e.status === 401) throw new Error('Ticketmaster rejected the API key (401).');
      log(`⚠ ${a.name}: ${e.message}`);
    }
  }

  const sgCache = state.seatgeek || {};
  if (env.SEATGEEK_CLIENT_ID && config.seatgeek?.enabled !== false) {
    log('→ SeatGeek');
    let dead = false;
    for (const a of tracked.slice(0, config.seatgeek?.maxArtists ?? 150)) {
      if (dead) break;
      try {
        const perf = await resolvePerformer(a, sgCache, env, http, now);
        a.sgMatched = !!perf;
        if (!perf) continue;
        for (const ev of await seatgeekEvents(perf.id, config, env, http)) take(parseSeatgeek(ev, home), a, 'seatgeek');
      } catch (e) {
        if (e.status === 401 || e.status === 403) { dead = true; log(`⚠ SeatGeek rejected the client ID (${e.status}) — skipping SeatGeek this run.`); notices.push('SeatGeek rejected its client ID, so only Ticketmaster was searched. Check the SEATGEEK_CLIENT_ID secret, or remove it.'); }
        else log(`⚠ SeatGeek ${a.name}: ${e.message}`);
      }
    }
  }

  // merge: same listing found via several artists, and the same show listed twice
  const rank = new Map(tracked.map((a, i) => [a.name, i]));
  const merged = [];
  const order = { ticketmaster: 0, titleSearch: 1, seatgeek: 2 };
  found.sort((x, y) => order[x.via] - order[y.via]);
  for (const { s, a, via } of found) {
    const cand = { ...s, artists: [{ name: a.name, tier: a.tier }], because: a.tier === 'similar' ? [...(a.because || [])] : [] };
    const cur = merged.find((m) => m.id === s.id) || merged.find((m) => sameShow(m, cand));
    if (!cur) { counts[via]++; merged.push({ ...cand, foundVia: via }); continue; }
    if (!cur.artists.some((x) => x.name === a.name)) cur.artists.push({ name: a.name, tier: a.tier });
    for (const b of cand.because) if (!cur.because.includes(b)) cur.because.push(b);
    if (cur.source !== s.source && s.url && !cur.altUrl) cur.altUrl = s.url;
    if (!cur.price && s.price) cur.price = s.price;
  }
  const shows = merged
    .map((s) => ({ ...s, tier: s.artists.some((x) => x.tier === 'favorite') ? 'favorite' : 'similar' }))
    .sort((a, b) => (a.localDate || '9').localeCompare(b.localDate || '9') || a.distance - b.distance);
  for (const s of shows) {
    s.artists.sort((x, y) => rank.get(x.name) - rank.get(y.name));
    s.driveMin = driveMinutes(s.distance);
    s.calendar = calendarUrl(s);
  }
  log(`Shows within ${config.maxRadiusMiles} mi: ${shows.length}`);

  const diff = diffShows(shows, seen, config, now);

  // weekly digest mode: new-show and coming-up news waits for digest day; on-sale alerts and warnings never wait
  let digest = null;
  const weekly = config.email?.mode === 'weekly';
  if (weekly && !diff.firstRun) {
    const day = (config.email.digestDay || 'sunday').toLowerCase();
    const pending = new Set([...(seen.pendingNew || []), ...diff.newShows.map((s) => s.id)]);
    const due = seen.lastDigest !== today && (weekdayOf(today) === day || (seen.lastDigest && daysBetween(seen.lastDigest, today) >= 8) || !seen.lastDigest && weekdayOf(today) === day);
    if (due) {
      const alertR = config.alertRadiusMiles ?? 60, remDays = config.reminderDays ?? 14;
      diff.newShows = shows.filter((s) => pending.has(s.id));
      diff.reminders = shows.filter((s) => !pending.has(s.id) && s.distance <= alertR && s.localDate && daysBetween(today, s.localDate) <= remDays);
      seen.pendingNew = [];
      seen.lastDigest = today;
      digest = { day };
    } else {
      seen.pendingNew = [...pending];
      diff.newShows = [];
      diff.reminders = [];
    }
  }
  const email = buildEmail({ ...diff, shows, config, pageUrl: env.PAGE_URL, notices: emailNotices, digest, now });

  const showsJson = {
    generatedAt: now.toISOString(),
    home: config.home,
    maxRadiusMiles: config.maxRadiusMiles,
    alertRadiusMiles: config.alertRadiusMiles,
    emailMode: weekly ? 'weekly' : 'instant',
    stats: { favorites: favorites.length, similar: similar.length, ticketmasterMatches: matched, found: counts, apiCalls: http.calls() },
    notices,
    artists: tracked.map((a) => ({
      name: a.name, tier: a.tier, score: Math.round(a.score * 10) / 10,
      sources: a.sources ? Object.keys(a.sources) : undefined,
      tracks: a.tracks || undefined,
      because: a.because,
      tmMatched: !!a.tmMatched,
      shows: shows.filter((s) => s.artists.some((x) => x.name === a.name)).length,
    })),
    shows,
  };
  return { showsJson, seen, attractions: cache, seatgeek: sgCache, email, diff };
}

// ───────────────────────── setup checker ─────────────────────────
/** Turns a raw failure into plain words plus the fix. */
export function explainError(e) {
  const m = String(e?.message || e);
  if (/Missing env (\w+)/.test(m)) { const k = m.match(/Missing env (\w+)/)[1]; return { what: `The secret ${k} is not set.`, fix: `In your GitHub repo: Settings → Secrets and variables → Actions → New repository secret → name it ${k}.` }; }
  if (/invalid_client/.test(m)) return { what: 'Spotify did not recognise the Client ID / Client Secret.', fix: 'Copy both again from developer.spotify.com → your app → Settings, and update the SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET secrets. Watch for a stray space.' };
  if (/invalid_grant/.test(m)) return { what: 'The Spotify refresh token is expired, revoked, or belongs to a different app.', fix: 'Open your radar page → Setup → Connect Spotify again, then update the SPOTIFY_REFRESH_TOKEN secret.' };
  if (/Ticketmaster rejected|ticketmaster.*\b401\b/i.test(m)) return { what: 'Ticketmaster rejected the API key.', fix: 'On developer.ticketmaster.com → My Apps, copy the Consumer Key (not the Consumer Secret) into the TICKETMASTER_KEY secret.' };
  if (/No artists from Spotify/.test(m)) return { what: 'Spotify connected, but returned no artists.', fix: 'Add at least one playlist link to config.json, or listen a bit so Spotify has top artists. Then reconnect on the Setup tab so every permission is granted.' };
  if (/config\.json/.test(m)) return { what: 'config.json is missing or is not valid JSON.', fix: 'Re-copy config.json from the Setup tab ("Build my config") — a missing comma or quote is the usual cause.' };
  if (/\b429\b/.test(m)) return { what: 'A service said "too many requests".', fix: 'Nothing to change. It clears by itself; the next daily run should work. If it keeps happening, lower "maxArtists" in config.json.' };
  if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(m)) return { what: 'A network hiccup stopped the scan.', fix: 'Nothing to change. Use Actions → Concert Radar → Run workflow to try again.' };
  return { what: m.slice(0, 300), fix: 'Run the workflow with mode "check" (Actions → Concert Radar → Run workflow → mode: check) for a line-by-line diagnosis.' };
}

/** Tests every key and setting. Returns {ok, results:[{name, ok:true|false|null, detail, fix}]} — ok:null means optional/skipped. */
export async function runCheck({ config, env, fetchImpl = fetch, delay = sleep }) {
  const http = makeHttp({ fetchImpl, delay, minGapMs: 0 });
  const results = [];
  const add = (name, ok, detail, fix) => results.push({ name, ok, detail, ...(fix ? { fix } : {}) });

  // config
  if (!config) add('config.json', false, 'Missing or not valid JSON.', explainError(new Error('config.json')).fix);
  else {
    const h = config.home || {};
    const okHome = Number.isFinite(h.lat) && Number.isFinite(h.lon) && Math.abs(h.lat) <= 90 && Math.abs(h.lon) <= 180;
    add('config.json · home', okHome, okHome ? `${h.name || 'Home'} (${h.lat}, ${h.lon})` : 'home.lat / home.lon must be numbers.', okHome ? null : 'Santa Monica is "lat": 34.0195, "lon": -118.4912.');
    const okR = config.maxRadiusMiles > 0 && (config.alertRadiusMiles ?? 60) <= config.maxRadiusMiles;
    add('config.json · radius', okR, okR ? `alerts within ${config.alertRadiusMiles ?? 60} mi, tracking out to ${config.maxRadiusMiles} mi` : 'alertRadiusMiles must not be larger than maxRadiusMiles.');
  }

  // Spotify
  const need = ['SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'SPOTIFY_REFRESH_TOKEN'].filter((k) => !env[k]);
  let token = null;
  if (need.length) add('Spotify secrets', false, `Not set: ${need.join(', ')}`, explainError(new Error(`Missing env ${need[0]}`)).fix);
  else {
    try {
      const tok = await spotifyToken(env, http);
      token = tok.access_token;
      add('Spotify sign-in', true, 'Client ID, Client Secret and refresh token all work.');
      const granted = new Set(String(tok.scope || '').split(/\s+/).filter(Boolean));
      const missing = granted.size ? SPOTIFY_SCOPES.filter((x) => !granted.has(x)) : [];
      add('Spotify permissions', missing.length ? false : true, missing.length ? `Missing: ${missing.join(', ')}` : 'Top artists, followed artists, liked songs and playlists are all allowed.', missing.length ? 'Open your radar page → Setup → Connect Spotify again (it now asks for the extra permissions), then update SPOTIFY_REFRESH_TOKEN.' : null);
    } catch (e) { const x = explainError(e); add('Spotify sign-in', false, x.what, x.fix); }
  }
  if (token && config) {
    const h = { headers: { Authorization: `Bearer ${token}` } };
    try {
      const d = await http(`${SP}/me/top/artists?time_range=medium_term&limit=5`, h);
      const n = d?.items?.length || 0;
      add('Spotify top artists', n ? true : null, n ? `e.g. ${d.items.slice(0, 3).map((a) => a.name).join(', ')}` : 'None yet — Spotify needs some listening history. Playlists, liked songs and follows still work.');
    } catch (e) { add('Spotify top artists', false, e.message.slice(0, 160), 'Reconnect Spotify on the Setup tab.'); }
    const lists = (config.playlists || []).filter((x) => !/PASTE/.test(x));
    if (!lists.length) add('Playlists', null, 'None listed in config.json. That is fine — top artists, follows and liked songs are still used.');
    for (const raw of lists) {
      const pid = parsePlaylistId(raw);
      if (!pid) { add(`Playlist ${raw}`, false, 'Not a Spotify playlist link or ID.', 'In Spotify: ⋯ → Share → Copy link to playlist, and paste that.'); continue; }
      try {
        const meta = await http(`${SP}/playlists/${pid}?fields=name`, h);
        const first = await http(`${SP}/playlists/${pid}/items?limit=1`, h);
        add(`Playlist · ${meta?.name || pid}`, true, `${first?.total ?? '?'} tracks, readable.`);
      } catch (e) { add(`Playlist ${pid}`, false, `Spotify refused (${e.status || 'error'}).`, 'The playlist is private, deleted, or not visible to your account. Open it in Spotify to confirm, or copy its songs into your own playlist.'); }
    }
  }

  // Ticketmaster
  if (!env.TICKETMASTER_KEY) add('Ticketmaster key', false, 'TICKETMASTER_KEY is not set.', explainError(new Error('Missing env TICKETMASTER_KEY')).fix);
  else {
    try {
      await http(`${TM}/attractions.json?keyword=radiohead&size=1&apikey=${env.TICKETMASTER_KEY}`);
      add('Ticketmaster key', true, 'Works.');
    } catch (e) { const x = e.status === 401 ? explainError(new Error('Ticketmaster rejected')) : explainError(e); add('Ticketmaster key', false, x.what, x.fix); }
  }

  // optional sources
  if (!env.LASTFM_KEY) add('Last.fm key', null, 'Not set — similar artists are switched off. Optional.');
  else {
    try {
      const d = await http(`https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&artist=Radiohead&limit=1&api_key=${env.LASTFM_KEY}&format=json`);
      if (d?.error) throw new Error(d.message || 'error');
      add('Last.fm key', true, 'Works.');
    } catch (e) { add('Last.fm key', false, 'Last.fm rejected the key.', 'Copy the "API key" (not the shared secret) from last.fm/api/accounts into the LASTFM_KEY secret — or delete the secret to switch similar artists off.'); }
  }
  if (!env.SEATGEEK_CLIENT_ID) add('SeatGeek client ID', null, 'Not set — only Ticketmaster is searched. Optional.');
  else {
    try { await http(`${SG}/performers?q=radiohead&per_page=1&client_id=${env.SEATGEEK_CLIENT_ID}`); add('SeatGeek client ID', true, 'Works.'); }
    catch (e) { add('SeatGeek client ID', false, `SeatGeek refused it (${e.status || 'error'}).`, 'Check the client ID in your SeatGeek developer account, or delete the SEATGEEK_CLIENT_ID secret.'); }
  }

  // email (can only confirm the secrets exist; a wrong password shows up as a failed "Email me" step)
  if (env.MAIL_USERNAME_SET !== undefined) {
    const u = env.MAIL_USERNAME_SET === 'true', pw = env.MAIL_PASSWORD_SET === 'true';
    add('Email secrets', u && pw, u && pw ? 'MAIL_USERNAME and MAIL_PASSWORD are set. (A wrong password would show as a failed "Email me" step.)' : `Not set: ${[!u && 'MAIL_USERNAME', !pw && 'MAIL_PASSWORD'].filter(Boolean).join(', ')}`, u && pw ? null : 'MAIL_USERNAME is your Gmail address; MAIL_PASSWORD is a 16-character app password from myaccount.google.com/apppasswords.');
  }

  return { ok: !results.some((r) => r.ok === false), results };
}

export function formatCheck({ ok, results }, md = false) {
  const icon = (r) => (r.ok === true ? '✅' : r.ok === false ? '❌' : '➖');
  const lines = results.map((r) => md
    ? `| ${icon(r)} | ${r.name} | ${r.detail}${r.fix ? `<br>**Fix:** ${r.fix}` : ''} |`
    : `${icon(r)} ${r.name}\n     ${r.detail}${r.fix ? `\n     Fix: ${r.fix}` : ''}`);
  const verdict = ok ? 'Everything required is working. Run the workflow in "scan" mode for your first email.' : `${results.filter((r) => r.ok === false).length} thing(s) to fix, marked ❌.`;
  return md ? `## Concert Radar setup check\n\n| | Check | Result |\n|---|---|---|\n${lines.join('\n')}\n\n${verdict}\n` : `${lines.join('\n')}\n\n${verdict}`;
}

// ───────────────────────── CLI ─────────────────────────
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const readJson = async (p, fb) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return fb; } };
const writeJson = async (p, v) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(v, null, 1) + '\n'); };

async function cli() {
  const [cmd, ...args] = process.argv.slice(2);
  const env = process.env;

  if (cmd === 'exchange') {
    const [code, uri] = args;
    if (!code || !uri) throw new Error('usage: node radar.mjs exchange <code> <redirect_uri>');
    const d = await exchangeCode(env, code, uri, makeHttp());
    console.log(`\nSPOTIFY_REFRESH_TOKEN=${d.refresh_token}\n`);
    return;
  }

  const config = await readJson(path.join(ROOT, 'config.json'), null);

  if (cmd === 'check') {
    const res = await runCheck({ config, env });
    console.log(formatCheck(res));
    if (env.GITHUB_STEP_SUMMARY) await fs.appendFile(env.GITHUB_STEP_SUMMARY, formatCheck(res, true));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (!config) throw new Error('config.json missing or invalid');
  const state = {
    seen: await readJson(path.join(ROOT, 'state/seen.json'), {}),
    attractions: await readJson(path.join(ROOT, 'state/attractions.json'), {}),
    seatgeek: await readJson(path.join(ROOT, 'state/seatgeek.json'), {}),
  };
  const r = await run({ config, env, state });
  await writeJson(path.join(ROOT, 'docs/shows.json'), r.showsJson);
  await writeJson(path.join(ROOT, 'state/seen.json'), r.seen);
  await writeJson(path.join(ROOT, 'state/attractions.json'), r.attractions);
  if (Object.keys(r.seatgeek).length) await writeJson(path.join(ROOT, 'state/seatgeek.json'), r.seatgeek);
  await fs.mkdir(path.join(ROOT, 'out'), { recursive: true });
  await fs.writeFile(path.join(ROOT, 'out/email.html'), r.email.html);
  await fs.writeFile(path.join(ROOT, 'out/email.txt'), r.email.text);
  const d = r.diff;
  console.log(`\nNew: ${d.newShows.length} · Coming up: ${d.reminders.length} · On sale soon: ${d.onsales.length + d.presales.length} · Email: ${r.email.send ? 'yes' : 'no'}`);
  if (env.GITHUB_OUTPUT) {
    await fs.appendFile(env.GITHUB_OUTPUT, `send=${r.email.send}\nsubject=${r.email.subject.replace(/[\r\n]+/g, ' ')}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch(async (e) => {
    const x = explainError(e);
    console.error(`✖ ${x.what}\n  Fix: ${x.fix}`);
    try {
      await fs.mkdir(path.join(ROOT, 'out'), { recursive: true });
      await fs.writeFile(path.join(ROOT, 'out/error.txt'), `Concert Radar could not finish today's scan.\n\nWhat happened: ${x.what}\n\nHow to fix it: ${x.fix}\n\nFor a line-by-line diagnosis: GitHub → Actions → Concert Radar → Run workflow → mode: check.\n`);
    } catch { /* best effort */ }
    process.exit(1);
  });
}
